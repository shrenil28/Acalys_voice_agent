import { Injectable, Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { decodeEmbedding } from "../embeddings/embedding-provider.js";
import { searchScope } from "./exact-vector-index.js";
import {
  VectorIndex,
  type VectorSearchHit,
  type VectorSearchRequest,
  type VectorSearchResult,
} from "./vector-index.js";

/**
 * Approximate nearest-neighbour search on `pgvector`, with an HNSW index.
 *
 * The vectors of record stay in `file_chunk_embeddings` as `bytea`. This backend maintains
 * a parallel `file_chunk_vectors` table in pgvector's own column type, which is what an
 * HNSW index can actually be built on. Keeping the bytea rows authoritative means an
 * operator can add, drop or rebuild this index without touching the embeddings themselves,
 * and switching backends never re-embeds a document.
 *
 * ### Why the table is created at boot rather than in a migration
 *
 * A `vector(N)` column and its HNSW index need N at DDL time, and N is `EMBEDDING_DIMENSIONS`
 * -- deployment configuration a plain SQL migration cannot read. So the DDL runs once at
 * startup, guarded by an advisory lock so concurrent boots serialize, and every statement is
 * `IF NOT EXISTS`. If the configured dimension no longer matches the existing column the
 * adapter refuses to start rather than silently writing vectors of the wrong width into an
 * index that would return nonsense.
 */
const ADVISORY_LOCK_KEY = "acalys:pgvector-index";
/** HNSW build parameters. Defaults chosen for recall over build speed. */
const HNSW_M = 16;
const HNSW_EF_CONSTRUCTION = 64;
/** Candidates the index examines per query. Higher trades latency for recall. */
const HNSW_EF_SEARCH = 100;

@Injectable()
export class PgVectorIndex extends VectorIndex {
  readonly kind = "pgvector" as const;
  readonly approximate = true;
  private readonly logger = new Logger(PgVectorIndex.name);

  constructor(private readonly database: Database, private readonly dimensions: number) {
    super();
  }

  /** True when the extension exists in this database and can therefore be used. */
  static async isAvailable(database: Database): Promise<boolean> {
    const rows = await database.db.execute(sql`
      SELECT 1 AS present FROM pg_available_extensions WHERE name = 'vector'
    `);
    return (rows as unknown as unknown[]).length > 0;
  }

  async ensureSchema(): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${ADVISORY_LOCK_KEY}, 0))`);
      await tx.execute(sql`CREATE EXTENSION IF NOT EXISTS vector`);

      const existing = await tx.execute(sql`
        SELECT a.atttypmod AS typmod
          FROM pg_attribute a
          JOIN pg_class c ON c.oid = a.attrelid
         WHERE c.relname = 'file_chunk_vectors' AND a.attname = 'embedding' AND a.attnum > 0
      `);
      const current = (existing as unknown as Array<{ typmod: number }>)[0];
      if (current && current.typmod !== this.dimensions) {
        // Fail closed. Writing 256-wide vectors into a 1536-wide column would either error
        // per row or, worse, build an index whose distances are meaningless.
        throw new Error(
          `file_chunk_vectors is built for ${current.typmod} dimensions but EMBEDDING_DIMENSIONS is `
          + `${this.dimensions}. Drop the table and re-index, or restore the previous dimension.`,
        );
      }

      await tx.execute(sql.raw(`
        CREATE TABLE IF NOT EXISTS file_chunk_vectors (
          org_id text NOT NULL,
          file_id text NOT NULL,
          processing_version integer NOT NULL,
          chunk_index integer NOT NULL,
          model_key text NOT NULL,
          embedding vector(${this.dimensions}) NOT NULL,
          PRIMARY KEY (file_id, processing_version, chunk_index, model_key),
          CONSTRAINT file_chunk_vectors_source_fkey
            FOREIGN KEY (file_id, processing_version, chunk_index)
            REFERENCES file_chunks (file_id, processing_version, chunk_index) ON DELETE CASCADE
        )
      `));
      // Cosine distance, matching the unit-length vectors the providers produce.
      await tx.execute(sql.raw(`
        CREATE INDEX IF NOT EXISTS file_chunk_vectors_hnsw_idx
          ON file_chunk_vectors USING hnsw (embedding vector_cosine_ops)
          WITH (m = ${HNSW_M}, ef_construction = ${HNSW_EF_CONSTRUCTION})
      `));
      // The tenancy pre-filter the search below leans on.
      await tx.execute(sql`
        CREATE INDEX IF NOT EXISTS file_chunk_vectors_org_file_idx
          ON file_chunk_vectors (org_id, file_id, model_key)
      `);
    });
    this.logger.log({
      event: "pgvector_index_ready", component: "vector_index", dimensions: this.dimensions,
    });
  }

  /**
   * Copies a file's newly written embeddings into the vector table.
   *
   * Reads from `file_chunk_embeddings` rather than taking vectors as arguments, so a
   * backfill of files indexed before this backend existed is the same code path.
   */
  async synchronize(orgId: string, fileId: string, processingVersion: number, modelKey: string): Promise<void> {
    /**
     * Decoding happens in Node, not SQL.
     *
     * The stored bytes are little-endian Float32 and pgvector's input is a text literal, so
     * bridging them in SQL would mean hand-rolling a byte-order conversion in PL/pgSQL --
     * exotic, slow, and a place for an endianness bug to hide silently as bad distances.
     * `decodeEmbedding` already does it, and it is the same function retrieval uses.
     */
    const rows = await this.database.db.execute(sql`
      SELECT chunk_index AS "chunkIndex", dimensions AS dimensions, embedding AS embedding
        FROM file_chunk_embeddings
       WHERE org_id = ${orgId} AND file_id = ${fileId}
         AND processing_version = ${processingVersion} AND model_key = ${modelKey}
       ORDER BY chunk_index
    `);

    const source = rows as unknown as Array<{ chunkIndex: number; dimensions: number; embedding: Buffer }>;
    if (source.length === 0) return;

    for (let start = 0; start < source.length; start += 500) {
      const batch = source.slice(start, start + 500);
      const values = batch.map((row) => {
        if (row.dimensions !== this.dimensions) {
          throw new Error(
            `Stored embedding is ${row.dimensions}-dimensional but this index is built for ${this.dimensions}.`,
          );
        }
        const buffer = Buffer.isBuffer(row.embedding)
          ? row.embedding
          : Buffer.from(row.embedding as unknown as Uint8Array);
        const literal = `[${Array.from(decodeEmbedding(buffer, this.dimensions)).join(",")}]`;
        return sql`(${orgId}, ${fileId}, ${processingVersion}, ${row.chunkIndex}, ${modelKey}, ${literal}::vector)`;
      });

      await this.database.db.execute(sql`
        INSERT INTO file_chunk_vectors
          (org_id, file_id, processing_version, chunk_index, model_key, embedding)
        VALUES ${sql.join(values, sql`, `)}
        ON CONFLICT (file_id, processing_version, chunk_index, model_key) DO NOTHING
      `);
    }
  }

  async forget(orgId: string, fileId: string): Promise<void> {
    await this.database.db.execute(sql`
      DELETE FROM file_chunk_vectors WHERE org_id = ${orgId} AND file_id = ${fileId}
    `);
  }

  async search(request: VectorSearchRequest): Promise<VectorSearchResult> {
    const literal = `[${Array.from(request.query).join(",")}]`;
    // Over-fetch, then apply the per-file diversity cap in memory. Doing it in SQL would
    // need a window function over the ANN scan and would defeat the index's own ordering.
    const cap = request.filters?.maxChunksPerFile;
    const fetch = cap === undefined ? request.topK : Math.min(request.topK * 8, 400);

    const rows = await this.database.db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL hnsw.ef_search = ${HNSW_EF_SEARCH}`));
      return tx.execute(sql`
        SELECT c.file_id AS "fileId", f.name AS "fileName", c.chunk_index AS "chunkIndex",
               c.content AS content, c.page_start AS "pageStart", c.page_end AS "pageEnd",
               1 - (v.embedding <=> ${literal}::vector) AS score
          FROM file_chunk_vectors v
          JOIN files f ON f.org_id = v.org_id AND f.id = v.file_id
          JOIN file_chunks c ON c.file_id = v.file_id
                            AND c.processing_version = v.processing_version
                            AND c.chunk_index = v.chunk_index
         WHERE v.model_key = ${request.modelKey}
           AND v.processing_version = f.processing_version
           AND ${searchScope(request)}
         ORDER BY v.embedding <=> ${literal}::vector
         LIMIT ${fetch}
      `);
    });

    const hits: VectorSearchHit[] = [];
    const perFile = new Map<string, number>();
    for (const row of rows as unknown as Array<VectorSearchHit & { score: string | number }>) {
      const score = typeof row.score === "string" ? Number.parseFloat(row.score) : row.score;
      if (request.minScore !== undefined && score < request.minScore) continue;
      if (cap !== undefined && (perFile.get(row.fileId) ?? 0) >= cap) continue;
      hits.push({ ...row, score });
      perFile.set(row.fileId, (perFile.get(row.fileId) ?? 0) + 1);
      if (hits.length >= request.topK) break;
    }

    // `scannedChunks` is the index's examined-candidate budget, not a full scan: reporting
    // a corpus-sized number here would misrepresent what an ANN query actually did.
    return { hits, scannedChunks: Math.min(HNSW_EF_SEARCH, fetch), truncated: false };
  }
}
