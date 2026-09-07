import { Injectable } from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { knowledgeBases } from "../../common/db/schema.js";
import { Errors } from "../../common/errors/api-error.js";
import { EmbeddingProvider, decodeEmbedding, dotProduct, normalizeVector } from "./embeddings/embedding-provider.js";
import type { QueryKnowledgeBase } from "./knowledge-base.schemas.js";

/**
 * Retrieval over a Knowledge Base.
 *
 * **This is the service the deferred runtime-RAG slice will consume.** It takes an
 * organization, a Knowledge Base and a query string, and returns scored chunks with their
 * source metadata. It does not know about HTTP, Assistants, Calls or the realtime runtime,
 * so wiring it into `RuntimeSession` later requires no change here.
 *
 * ### Why an exact scan
 *
 * `pgvector` is not available on the target PostgreSQL, so there is no ANN index to query.
 * Rather than pretend otherwise, this scans the Knowledge Base's vectors exactly and keeps
 * a bounded top-K. The consequences are stated rather than hidden:
 *
 *  - Results are exact, not approximate. At preview and small-corpus scale that is better
 *    than an ANN index, not worse.
 *  - Cost is linear in indexed chunks, so `MAX_CANDIDATE_CHUNKS` caps the work per query
 *    and the response reports when the cap truncated the scan.
 *  - Memory is O(batch + K), not O(corpus): vectors stream in pages and only the running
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
  /** True when the candidate ceiling stopped the scan before the whole corpus was seen. */
  readonly truncated: boolean;
};

@Injectable()
export class KnowledgeBaseRetrievalService {
  constructor(
    private readonly database: Database,
    private readonly embeddings: EmbeddingProvider,
  ) {}

  async query(orgId: string, knowledgeBaseId: string, input: QueryKnowledgeBase): Promise<RetrievalResult> {
    const [knowledgeBase] = await this.database.db.select().from(knowledgeBases).where(and(
      eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.id, knowledgeBaseId), isNull(knowledgeBases.deletedAt)));
    if (!knowledgeBase) throw Errors.notFound("knowledge_base");

    if (knowledgeBase.modelKey !== this.embeddings.modelKey) {
      throw Errors.conflict("KNOWLEDGE_BASE_MODEL_MISMATCH",
        "This Knowledge Base was indexed with a different embedding model than this deployment provides.",
        { indexedWith: knowledgeBase.embeddingModel });
    }
    if (knowledgeBase.indexStatus === "empty" || knowledgeBase.indexedChunkCount === 0) {
      // Not an error: an un-indexed Knowledge Base has nothing to say, and reporting that
      // as a failure would make a normal state look broken.
      return { results: [], scannedChunks: 0, truncated: false };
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
      const page = await this.candidatePage(orgId, knowledgeBaseId, offset, CANDIDATE_PAGE_SIZE);
      if (page.length === 0) break;

      for (const candidate of page) {
        scanned += 1;
        const score = dotProduct(queryVector, decodeEmbedding(candidate.embedding, knowledgeBase.embeddingDimensions));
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

    return { results: best, scannedChunks: scanned, truncated };
  }

  /**
   * One page of candidate vectors with the content and provenance needed to return a hit.
   *
   * Ordered by `(file_id, chunk_index)`, which is the primary key order of both tables the
   * join walks, so paging is stable and does not re-see or skip rows between pages.
   */
  private async candidatePage(orgId: string, knowledgeBaseId: string, offset: number, limit: number) {
    const rows = await this.database.db.execute(sql`
      SELECT c.file_id AS "fileId", f.name AS "fileName", c.chunk_index AS "chunkIndex",
             c.content AS content, c.page_start AS "pageStart", c.page_end AS "pageEnd",
             e.embedding AS embedding
        FROM knowledge_base_files kbf
        JOIN files f ON f.org_id = kbf.org_id AND f.id = kbf.file_id
        JOIN file_chunks c ON c.org_id = kbf.org_id AND c.file_id = kbf.file_id
                          AND c.processing_version = f.processing_version
        JOIN file_chunk_embeddings e ON e.file_id = c.file_id
                                    AND e.processing_version = c.processing_version
                                    AND e.chunk_index = c.chunk_index
                                    AND e.model_key = ${this.embeddings.modelKey}
       WHERE kbf.org_id = ${orgId}
         AND kbf.knowledge_base_id = ${knowledgeBaseId}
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
