import { Injectable } from "@nestjs/common";
import { sql, type SQL } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { decodeEmbedding, dotProduct } from "../embeddings/embedding-provider.js";
import {
  VectorIndex,
  type VectorSearchHit,
  type VectorSearchRequest,
  type VectorSearchResult,
} from "./vector-index.js";

/**
 * Exact nearest-neighbour search, for deployments without `pgvector`.
 *
 * It compares every candidate, which is linear in corpus size and therefore the reason the
 * pgvector backend exists. What it is not is a stub: results are exact rather than
 * approximate, memory is O(page + K) because vectors stream in pages and only the running
 * top-K is retained, and `MAX_CANDIDATE_CHUNKS` bounds the work so a large Knowledge Base
 * degrades into a reported truncation rather than a slow query nobody budgeted for.
 */
const CANDIDATE_PAGE_SIZE = 1_000;
const MAX_CANDIDATE_CHUNKS = 50_000;

@Injectable()
export class ExactVectorIndex extends VectorIndex {
  readonly kind = "exact" as const;
  readonly approximate = false;

  constructor(private readonly database: Database) {
    super();
  }

  /** Nothing to keep in step: this backend reads `file_chunk_embeddings` directly. */
  async synchronize(): Promise<void> {}
  async forget(): Promise<void> {}

  async search(request: VectorSearchRequest): Promise<VectorSearchResult> {
    const best: VectorSearchHit[] = [];
    const perFile = new Map<string, number>();
    let scanned = 0;
    let offset = 0;
    let truncated = false;

    for (;;) {
      const page = await this.candidatePage(request, offset, CANDIDATE_PAGE_SIZE);
      if (page.length === 0) break;

      for (const candidate of page) {
        scanned += 1;
        const score = dotProduct(request.query, decodeEmbedding(candidate.embedding, request.dimensions));
        if (request.minScore !== undefined && score < request.minScore) continue;
        if (best.length >= request.topK && score <= best[best.length - 1]!.score) continue;

        const cap = request.filters?.maxChunksPerFile;
        if (cap !== undefined && (perFile.get(candidate.fileId) ?? 0) >= cap) continue;

        const entry: VectorSearchHit = {
          fileId: candidate.fileId,
          fileName: candidate.fileName,
          chunkIndex: candidate.chunkIndex,
          content: candidate.content,
          score,
          pageStart: candidate.pageStart,
          pageEnd: candidate.pageEnd,
        };
        const at = best.findIndex((existing) => score > existing.score);
        if (at === -1) best.push(entry);
        else best.splice(at, 0, entry);
        perFile.set(candidate.fileId, (perFile.get(candidate.fileId) ?? 0) + 1);
        if (best.length > request.topK) {
          const dropped = best.pop()!;
          perFile.set(dropped.fileId, Math.max(0, (perFile.get(dropped.fileId) ?? 1) - 1));
        }
      }

      offset += page.length;
      if (page.length < CANDIDATE_PAGE_SIZE) break;
      if (offset >= MAX_CANDIDATE_CHUNKS) {
        truncated = true;
        break;
      }
    }

    return { hits: best, scannedChunks: scanned, truncated };
  }

  private async candidatePage(request: VectorSearchRequest, offset: number, limit: number) {
    const rows = await this.database.db.execute(sql`
      SELECT c.file_id AS "fileId", f.name AS "fileName", c.chunk_index AS "chunkIndex",
             c.content AS content, c.page_start AS "pageStart", c.page_end AS "pageEnd",
             e.embedding AS embedding
        FROM files f
        JOIN file_chunks c ON c.org_id = f.org_id AND c.file_id = f.id
                          AND c.processing_version = f.processing_version
        JOIN file_chunk_embeddings e ON e.file_id = c.file_id
                                    AND e.processing_version = c.processing_version
                                    AND e.chunk_index = c.chunk_index
                                    AND e.model_key = ${request.modelKey}
       WHERE ${searchScope(request)}
       ORDER BY c.file_id, c.chunk_index
       LIMIT ${limit} OFFSET ${offset}
    `);
    return (rows as unknown as Array<{
      fileId: string; fileName: string; chunkIndex: number; content: string;
      pageStart: number | null; pageEnd: number | null; embedding: Buffer;
    }>).map((row) => ({
      ...row,
      embedding: Buffer.isBuffer(row.embedding) ? row.embedding : Buffer.from(row.embedding as unknown as Uint8Array),
    }));
  }
}

/**
 * The tenancy and filter predicate, shared by both index backends.
 *
 * `f.org_id = ...` is the load-bearing clause and is never optional: a Knowledge Base's
 * file ids come from a Query Tool's JSON, which no foreign key constrains, so this is what
 * makes a foreign id retrieve nothing instead of leaking a chunk. Every filter below is a
 * parameterized comparison against a column -- there is no path from caller input to SQL text.
 */
export function searchScope(request: VectorSearchRequest): SQL {
  const clauses: SQL[] = [
    sql`f.org_id = ${request.orgId}`,
    sql`f.deleted_at IS NULL`,
    sql`f.status = 'ready'`,
    sql`f.id IN (${sql.join(request.fileIds.map((id) => sql`${id}`), sql`, `)})`,
  ];
  const filters = request.filters;
  if (filters?.mimeTypes && filters.mimeTypes.length > 0) {
    clauses.push(sql`f.mime_type IN (${sql.join(filters.mimeTypes.map((type) => sql`${type}`), sql`, `)})`);
  }
  /**
   * ISO text with an explicit cast, not a raw `Date`.
   *
   * A raw `sql` template has no column metadata to infer an encoder from, so a JS Date
   * reaches the driver as an object it cannot serialize and the whole query fails. The cast
   * keeps the comparison typed in PostgreSQL rather than relying on inference.
   */
  if (filters?.createdAfter) {
    clauses.push(sql`f.created_at >= ${filters.createdAfter.toISOString()}::timestamptz`);
  }
  if (filters?.createdBefore) {
    clauses.push(sql`f.created_at <= ${filters.createdBefore.toISOString()}::timestamptz`);
  }
  return sql.join(clauses, sql` AND `);
}
