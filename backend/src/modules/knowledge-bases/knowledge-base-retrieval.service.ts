import { Injectable } from "@nestjs/common";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { files } from "../../common/db/schema.js";
import { EmbeddingProvider, decodeEmbedding, dotProduct, normalizeVector } from "./embeddings/embedding-provider.js";
import type { QueryKnowledgeBase } from "./knowledge-base.schemas.js";

/**
 * Retrieval over a Knowledge Base, where a Knowledge Base is a set of Files.
 *
 * **This is the service the deferred runtime-RAG slice consumes.** It takes an
 * organization, a file set and a query string, and returns scored chunks with their source
 * metadata. It knows nothing about HTTP, Tools, Assistants, Calls or the realtime runtime,
 * so wiring it into `RuntimeSession` later requires no change here.
 *
 * ### Tenancy is structural, not a validation step
 *
 * The file set arrives from a Query Tool's JSON configuration, which no foreign key can
 * constrain. Isolation therefore does not rest on validating those ids: every query joins
 * `files` on `org_id` and filters `deleted_at IS NULL`, so a file id belonging to another
 * organization -- however it reached that configuration -- matches no row and contributes
 * no chunk. {@link resolveFileSet} exists to give the caller a clear answer, not to be the
 * thing that prevents the leak.
 *
 * ### Why an exact scan
 *
 * `pgvector` is not available on the target PostgreSQL, so there is no ANN index to query.
 * Rather than pretend otherwise, this scans the file set's vectors exactly and keeps a
 * bounded top-K. The consequences are stated rather than hidden:
 *
 *  - Results are exact, not approximate. At this scale that is better, not worse.
 *  - Cost is linear in indexed chunks, so `MAX_CANDIDATE_CHUNKS` caps work per query and
 *    the response reports when the cap truncated the scan.
 *  - Memory is O(page + K), not O(corpus): vectors stream in pages and only the running
 *    top-K is retained.
 *
 * The path to scale is a `pgvector` adapter behind this same method -- the stored format is
 * already Float32 little-endian, which is pgvector's wire format, so the vectors migrate
 * without re-embedding a single document.
 */
const CANDIDATE_PAGE_SIZE = 1_000;
const MAX_CANDIDATE_CHUNKS = 50_000;

export type RetrievedChunk = {
  readonly fileId: string;
  readonly fileName: string;
  readonly chunkIndex: number;
  readonly content: string;
  readonly score: number;
  readonly pageStart: number | null;
  readonly pageEnd: number | null;
};

export type RetrievalResult = {
  readonly results: readonly RetrievedChunk[];
  readonly scannedChunks: number;
  /** True when the candidate ceiling stopped the scan before the whole set was compared. */
  readonly truncated: boolean;
  /** Files named in the request that are not searchable, and why. */
  readonly unavailableFiles: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
};

@Injectable()
export class KnowledgeBaseRetrievalService {
  constructor(
    private readonly database: Database,
    private readonly embeddings: EmbeddingProvider,
  ) {}

  async query(orgId: string, input: QueryKnowledgeBase): Promise<RetrievalResult> {
    const requested = [...new Set(input.fileIds)];
    const { searchable, unavailable } = await this.resolveFileSet(orgId, requested);

    if (searchable.length === 0) {
      // Not an error: a Knowledge Base whose files are still processing has nothing to say
      // yet, and reporting that as a failure would make a normal state look broken.
      return { results: [], scannedChunks: 0, truncated: false, unavailableFiles: unavailable };
    }

    const embedded = await this.embeddings.embed([input.query]);
    const queryVector = normalizeVector(embedded.vectors[0]!);

    // A bounded min-heap would be asymptotically better; at K <= 50 an insertion into a
    // sorted array of at most 50 entries is faster in practice and far easier to verify.
    const best: RetrievedChunk[] = [];
    let scanned = 0;
    let offset = 0;
    let truncated = false;

    for (;;) {
      const page = await this.candidatePage(orgId, searchable, offset, CANDIDATE_PAGE_SIZE);
      if (page.length === 0) break;

      for (const candidate of page) {
        scanned += 1;
        const score = dotProduct(queryVector, decodeEmbedding(candidate.embedding, this.embeddings.dimensions));
        if (input.minScore !== undefined && score < input.minScore) continue;
        if (best.length >= input.topK && score <= best[best.length - 1]!.score) continue;

        const entry: RetrievedChunk = {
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
        if (best.length > input.topK) best.pop();
      }

      offset += page.length;
      if (page.length < CANDIDATE_PAGE_SIZE) break;
      if (offset >= MAX_CANDIDATE_CHUNKS) {
        truncated = true;
        break;
      }
    }

    return { results: best, scannedChunks: scanned, truncated, unavailableFiles: unavailable };
  }

  /**
   * Splits the requested set into what can actually be searched and what cannot.
   *
   * A file belonging to another organization and one that does not exist produce the SAME
   * reason, so this response cannot be used to prove a foreign id is real.
   */
  private async resolveFileSet(orgId: string, requested: readonly string[]): Promise<{
    searchable: string[];
    unavailable: Array<{ id: string; reason: string }>;
  }> {
    if (requested.length === 0) return { searchable: [], unavailable: [] };
    const rows = await this.database.db
      .select({ id: files.id, status: files.status })
      .from(files)
      .where(and(eq(files.orgId, orgId), inArray(files.id, [...requested]), isNull(files.deletedAt)));

    const byId = new Map(rows.map((row) => [row.id, row.status as string]));
    const searchable: string[] = [];
    const unavailable: Array<{ id: string; reason: string }> = [];
    for (const id of requested) {
      const status = byId.get(id);
      if (status === "ready") searchable.push(id);
      else unavailable.push({ id, reason: status ?? "not_found" });
    }
    return { searchable, unavailable };
  }

  /**
   * One page of candidate vectors with the content and provenance needed to return a hit.
   *
   * Restricted to each file's CURRENT processing version, so a re-ingested document does
   * not retrieve text it no longer contains. Ordered by `(file_id, chunk_index)`, the
   * primary-key order of both tables the join walks, so paging neither repeats nor skips.
   */
  private async candidatePage(orgId: string, fileIds: readonly string[], offset: number, limit: number) {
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
                                    AND e.model_key = ${this.embeddings.modelKey}
       WHERE f.org_id = ${orgId}
         AND f.id IN (${sql.join(fileIds.map((id) => sql`${id}`), sql`, `)})
         AND f.deleted_at IS NULL
         AND f.status = 'ready'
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
