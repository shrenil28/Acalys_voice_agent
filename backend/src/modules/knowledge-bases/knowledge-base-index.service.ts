import { Injectable, Logger } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { fileChunkEmbeddings, knowledgeBaseFiles, knowledgeBases } from "../../common/db/schema.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { env } from "../../config/env.js";
import { EmbeddingError, EmbeddingProvider, encodeEmbedding } from "./embeddings/embedding-provider.js";

export type IndexOutcome =
  | { readonly kind: "indexed"; readonly embeddedChunks: number; readonly totalChunks: number }
  | { readonly kind: "obsolete"; readonly reason: string }
  | { readonly kind: "failed"; readonly code: string; readonly retryable: boolean };

/**
 * Computes and stores the embeddings a Knowledge Base needs to be queryable.
 *
 * Embeddings are keyed by `(file, processing version, ordinal, model key)` and NOT by
 * Knowledge Base, so two Knowledge Bases over the same documents and the same model share
 * one set of vectors and the second costs nothing to index. That is also what makes this
 * job resumable: it embeds only what is missing, so a crash halfway leaves the completed
 * work in place and the retry picks up where it stopped rather than paying for it twice.
 */
@Injectable()
export class KnowledgeBaseIndexService {
  private readonly logger = new Logger(KnowledgeBaseIndexService.name);

  constructor(
    private readonly database: Database,
    private readonly embeddings: EmbeddingProvider,
  ) {}

  async index(orgId: string, knowledgeBaseId: string): Promise<IndexOutcome> {
    const [knowledgeBase] = await this.database.db.select().from(knowledgeBases)
      .where(and(eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.id, knowledgeBaseId)));
    if (!knowledgeBase || knowledgeBase.deletedAt) return { kind: "obsolete", reason: "knowledge_base_absent" };

    /**
     * A Knowledge Base created under a different embedding model than this process runs.
     *
     * Embedding its chunks with the current model would write vectors under a model key
     * the Knowledge Base does not query by -- the index would silently never populate. The
     * failure is permanent and explicit instead.
     */
    if (knowledgeBase.modelKey !== this.embeddings.modelKey) {
      return this.fail(orgId, knowledgeBaseId, "embedding_model_mismatch",
        "This Knowledge Base was created for a different embedding model than this deployment provides.", false);
    }

    await this.database.db.update(knowledgeBases).set({
      indexStatus: "indexing", indexErrorCode: null, indexErrorMessage: null, updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.id, knowledgeBaseId)));

    const startedAt = Date.now();
    let embedded = 0;
    const batchSize = Math.min(this.embeddings.maxBatch, env().EMBEDDING_MAX_BATCH);

    try {
      for (;;) {
        const pending = await this.pendingChunks(orgId, knowledgeBaseId, batchSize);
        if (pending.length === 0) break;

        const result = await this.embeddings.embed(pending.map((chunk) => chunk.content));
        await this.database.db.insert(fileChunkEmbeddings).values(pending.map((chunk, index) => ({
          orgId,
          fileId: chunk.fileId,
          processingVersion: chunk.processingVersion,
          chunkIndex: chunk.chunkIndex,
          modelKey: result.modelKey,
          provider: this.embeddings.provider,
          model: this.embeddings.model,
          dimensions: this.embeddings.dimensions,
          embedding: encodeEmbedding(result.vectors[index]!),
          // A concurrent index of another Knowledge Base over the same file may have
          // written these already; the vectors are identical, so the first writer wins.
        }))).onConflictDoNothing();
        embedded += pending.length;
      }
    } catch (error) {
      if (error instanceof EmbeddingError) {
        return this.fail(orgId, knowledgeBaseId, error.code, error.message, error.retryable);
      }
      return this.fail(orgId, knowledgeBaseId, "index_failed", "Indexing failed.", true);
    }

    const total = await this.markIndexed(orgId, knowledgeBaseId);
    this.logger.log({
      event: "knowledge_base_indexed", component: "knowledge_base_index",
      orgId, knowledgeBaseId, embeddedChunks: embedded, indexedChunkCount: total,
      durationMs: Date.now() - startedAt,
    });
    return { kind: "indexed", embeddedChunks: embedded, totalChunks: total };
  }

  /**
   * The next batch of member chunks that have no vector for this model key.
   *
   * Restricted to each member File's CURRENT processing version: a File that was re-ingested
   * has superseded chunks, and embedding those would spend the budget on text that
   * retrieval will never look at.
   */
  private async pendingChunks(orgId: string, knowledgeBaseId: string, limit: number) {
    const rows = await this.database.db.execute(sql`
      SELECT c.file_id AS "fileId", c.processing_version AS "processingVersion",
             c.chunk_index AS "chunkIndex", c.content AS content
        FROM knowledge_base_files kbf
        JOIN files f ON f.org_id = kbf.org_id AND f.id = kbf.file_id
        JOIN file_chunks c ON c.org_id = kbf.org_id AND c.file_id = kbf.file_id
                          AND c.processing_version = f.processing_version
       WHERE kbf.org_id = ${orgId}
         AND kbf.knowledge_base_id = ${knowledgeBaseId}
         AND f.deleted_at IS NULL
         AND f.status = 'ready'
         AND NOT EXISTS (
           SELECT 1 FROM file_chunk_embeddings e
            WHERE e.file_id = c.file_id AND e.processing_version = c.processing_version
              AND e.chunk_index = c.chunk_index AND e.model_key = ${this.embeddings.modelKey})
       ORDER BY c.file_id, c.chunk_index
       LIMIT ${limit}
    `);
    return rows as unknown as Array<{ fileId: string; processingVersion: number; chunkIndex: number; content: string }>;
  }

  /**
   * Records completion, and the processing version each member was indexed at.
   *
   * Storing the version per membership is what lets the UI say "this file changed since the
   * Knowledge Base was indexed" instead of showing a `ready` index over stale vectors.
   */
  private async markIndexed(orgId: string, knowledgeBaseId: string): Promise<number> {
    return this.database.db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE knowledge_base_files kbf
           SET indexed_processing_version = f.processing_version, updated_at = clock_timestamp()
          FROM files f
         WHERE f.org_id = kbf.org_id AND f.id = kbf.file_id
           AND kbf.org_id = ${orgId} AND kbf.knowledge_base_id = ${knowledgeBaseId}
      `);
      const counted = await tx.execute(sql`
        SELECT count(*)::int AS total
          FROM knowledge_base_files kbf
          JOIN files f ON f.org_id = kbf.org_id AND f.id = kbf.file_id
          JOIN file_chunk_embeddings e ON e.file_id = kbf.file_id
                                      AND e.processing_version = f.processing_version
                                      AND e.model_key = ${this.embeddings.modelKey}
         WHERE kbf.org_id = ${orgId} AND kbf.knowledge_base_id = ${knowledgeBaseId}
           AND f.deleted_at IS NULL
      `);
      const total = Number((counted as unknown as Array<{ total: number }>)[0]?.total ?? 0);

      const [updated] = await tx.update(knowledgeBases).set({
        // A Knowledge Base whose membership changed WHILE indexing stays stale: this run
        // indexed a set that is no longer current, and claiming `ready` would hide that.
        indexStatus: sql`CASE WHEN ${knowledgeBases.indexStatus} = 'indexing' THEN 'ready' ELSE ${knowledgeBases.indexStatus} END`,
        indexedChunkCount: total,
        lastIndexedAt: sql`clock_timestamp()`,
        indexErrorCode: null,
        indexErrorMessage: null,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.id, knowledgeBaseId))).returning();

      if (updated) {
        await emitPlatformEvent(tx, {
          orgId, type: "knowledge_base.index.updated", aggregateId: knowledgeBaseId,
          payload: { id: knowledgeBaseId, indexStatus: updated.indexStatus, indexedChunkCount: total },
        });
      }
      return total;
    });
  }

  private async fail(
    orgId: string, knowledgeBaseId: string, code: string, message: string, retryable: boolean,
  ): Promise<IndexOutcome> {
    if (!retryable) {
      await this.database.db.transaction(async (tx) => {
        const [updated] = await tx.update(knowledgeBases).set({
          indexStatus: "failed",
          indexErrorCode: code,
          indexErrorMessage: sanitizeDiagnosticMessage(message, { fallback: "indexing failed", limit: 1000 }),
          updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.id, knowledgeBaseId))).returning();
        if (updated) {
          await emitPlatformEvent(tx, {
            orgId, type: "knowledge_base.index.updated", aggregateId: knowledgeBaseId,
            payload: { id: knowledgeBaseId, indexStatus: "failed", errorCode: code },
          });
        }
      });
    }
    this.logger.warn({
      event: "knowledge_base_index_failed", component: "knowledge_base_index",
      orgId, knowledgeBaseId, errorCode: code, retryable,
    });
    return { kind: "failed", code, retryable };
  }

  /** Terminal close-out when the job exhausts its attempt budget. */
  async markExhausted(orgId: string, knowledgeBaseId: string, code: string): Promise<void> {
    await this.fail(orgId, knowledgeBaseId, code, "Indexing did not succeed within its attempt budget.", false);
  }
}
