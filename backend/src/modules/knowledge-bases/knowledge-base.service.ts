import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import {
  auditEvents,
  files,
  idempotencyKeys,
  knowledgeBaseFiles,
  knowledgeBases,
  queryToolKnowledgeBases,
} from "../../common/db/schema.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import { Errors } from "../../common/errors/api-error.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import type { Principal } from "../../common/http/request-context.js";
import { newId } from "../../common/security/ids.js";
import { env } from "../../config/env.js";
import { requestHash, validateIdempotencyKey } from "../idempotency/idempotency.js";
import { EmbeddingProvider } from "./embeddings/embedding-provider.js";
import type {
  CreateKnowledgeBase,
  KnowledgeBaseListQuery,
  ReplaceKnowledgeBaseFiles,
  UpdateKnowledgeBase,
} from "./knowledge-base.schemas.js";

export const KNOWLEDGE_BASE_INDEX_JOB_KIND = "knowledge_base.index";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type KnowledgeBaseRow = typeof knowledgeBases.$inferSelect;
type Context = { principal: Principal; requestId?: string };

export function presentKnowledgeBase(row: KnowledgeBaseRow) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    revision: row.revision,
    fileCount: row.fileCount,
    indexStatus: row.indexStatus,
    indexedChunkCount: row.indexedChunkCount,
    lastIndexedAt: row.lastIndexedAt?.toISOString() ?? null,
    indexErrorCode: row.indexErrorCode,
    indexErrorMessage: row.indexErrorMessage,
    /**
     * The retrieval identity is reported but not settable. Customers need it to reason
     * about why two Knowledge Bases cannot be compared or merged; nobody needs to choose it
     * per Knowledge Base, and offering the choice would let one organization create two
     * incomparable vector spaces that look identical in the API.
     */
    embedding: {
      provider: row.embeddingProvider,
      model: row.embeddingModel,
      dimensions: row.embeddingDimensions,
    },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class KnowledgeBaseService {
  constructor(
    private readonly database: Database,
    private readonly embeddings: EmbeddingProvider,
  ) {}

  async list(orgId: string, query: KnowledgeBaseListQuery) {
    const filters: SQL[] = [eq(knowledgeBases.orgId, orgId), isNull(knowledgeBases.deletedAt)];
    if (query.after) filters.push(lt(knowledgeBases.id, query.after));
    if (query.search) {
      const pattern = `%${query.search.replace(/[\\%_]/g, "\\$&")}%`;
      filters.push(sql`(${knowledgeBases.name} ILIKE ${pattern} OR ${knowledgeBases.description} ILIKE ${pattern})`);
    }
    const rows = await this.database.db.select().from(knowledgeBases).where(and(...filters))
      .orderBy(desc(knowledgeBases.id)).limit(query.limit + 1);
    return {
      items: rows.slice(0, query.limit).map(presentKnowledgeBase),
      nextCursor: rows.length > query.limit ? rows[query.limit - 1]!.id : null,
    };
  }

  async get(orgId: string, id: string) {
    const row = await this.requireLive(orgId, id);
    return { ...presentKnowledgeBase(row), files: await this.members(orgId, id) };
  }

  /** Membership, with each member's live File status so the UI can show a stale member. */
  private async members(orgId: string, knowledgeBaseId: string) {
    const rows = await this.database.db
      .select({
        fileId: knowledgeBaseFiles.fileId,
        position: knowledgeBaseFiles.position,
        indexedProcessingVersion: knowledgeBaseFiles.indexedProcessingVersion,
        name: files.name,
        status: files.status,
        sizeBytes: files.sizeBytes,
        mimeType: files.mimeType,
        chunkCount: files.chunkCount,
        processingVersion: files.processingVersion,
      })
      .from(knowledgeBaseFiles)
      .innerJoin(files, and(eq(files.orgId, knowledgeBaseFiles.orgId), eq(files.id, knowledgeBaseFiles.fileId)))
      .where(and(eq(knowledgeBaseFiles.orgId, orgId), eq(knowledgeBaseFiles.knowledgeBaseId, knowledgeBaseId)))
      .orderBy(asc(knowledgeBaseFiles.position), asc(knowledgeBaseFiles.fileId));

    return rows.map((row) => ({
      id: row.fileId,
      name: row.name,
      status: row.status,
      sizeBytes: row.sizeBytes,
      mimeType: row.mimeType,
      chunkCount: row.chunkCount,
      /** True when the File has been re-ingested since this Knowledge Base last indexed it. */
      indexStale: row.indexedProcessingVersion !== row.processingVersion,
    }));
  }

  async create(orgId: string, input: CreateKnowledgeBase, context: Context, rawKey: string) {
    let key: string;
    try {
      key = validateIdempotencyKey(rawKey);
    } catch {
      throw Errors.validation({ idempotencyKey: "Use 1-255 visible ASCII characters." });
    }
    const hash = requestHash(input);
    const route = `POST /dashboard/v1/knowledge-bases:${context.principal.actorId}`;
    const config = env();

    try {
      return await this.database.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([orgId, route, key])}, 0))`);
        await tx.delete(idempotencyKeys).where(and(
          eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, route), eq(idempotencyKeys.key, key),
          sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`));
        const [prior] = await tx.select().from(idempotencyKeys).where(and(
          eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, route), eq(idempotencyKeys.key, key)));
        if (prior) {
          if (prior.requestHash !== hash) {
            throw Errors.conflict("IDEMPOTENCY_KEY_REUSED", "This key was used for a different Knowledge Base.");
          }
          return prior.responseBody as ReturnType<typeof presentKnowledgeBase>;
        }

        const id = newId("knowledgeBase");
        const [row] = await tx.insert(knowledgeBases).values({
          id, orgId,
          name: input.name,
          description: input.description,
          embeddingProvider: this.embeddings.provider,
          embeddingModel: this.embeddings.model,
          embeddingDimensions: this.embeddings.dimensions,
          modelKey: this.embeddings.modelKey,
          createdByUserId: context.principal.authType === "session" ? context.principal.actorId : null,
        }).returning();

        if (input.fileIds.length > 0) {
          await this.writeMembership(tx, orgId, id, input.fileIds, context, config.KNOWLEDGE_BASE_MAX_FILES);
        }
        const [current] = await tx.select().from(knowledgeBases).where(eq(knowledgeBases.id, id));
        const result = presentKnowledgeBase(current ?? row!);

        await this.audit(tx, context, orgId, id, "knowledge_base.created", { fileCount: input.fileIds.length });
        await emitPlatformEvent(tx, { orgId, type: "knowledge_base.created", aggregateId: id, payload: { id } });
        await tx.insert(idempotencyKeys).values({
          id: newId("idempotency"), orgId, route, key, requestHash: hash,
          resourceType: "knowledge_base", resourceId: id, responseStatus: 201, responseBody: result,
          expiresAt: sql`clock_timestamp() + interval '24 hours'`,
        });
        return result;
      });
    } catch (error) {
      if (isPostgresConstraint(error, "23505", ["knowledge_bases_org_name_uidx"])) {
        throw Errors.conflict("KNOWLEDGE_BASE_NAME_TAKEN", "A Knowledge Base with this name already exists.");
      }
      throw error;
    }
  }

  async update(orgId: string, id: string, input: UpdateKnowledgeBase, revision: number, context: Context) {
    try {
      return await this.database.db.transaction(async (tx) => {
        const row = await this.lockLive(tx, orgId, id);
        if (row.revision !== revision) throw Errors.preconditionFailed({ currentRevision: row.revision });
        const [updated] = await tx.update(knowledgeBases).set({
          name: input.name ?? row.name,
          description: input.description ?? row.description,
          revision: row.revision + 1,
          updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.id, id))).returning();
        await this.audit(tx, context, orgId, id, "knowledge_base.updated", {});
        await emitPlatformEvent(tx, { orgId, type: "knowledge_base.updated", aggregateId: id, payload: { id } });
        return presentKnowledgeBase(updated!);
      });
    } catch (error) {
      if (isPostgresConstraint(error, "23505", ["knowledge_bases_org_name_uidx"])) {
        throw Errors.conflict("KNOWLEDGE_BASE_NAME_TAKEN", "A Knowledge Base with this name already exists.");
      }
      throw error;
    }
  }

  /**
   * Replaces the complete File membership in one transaction.
   *
   * Every id is validated against the caller's organization before anything is written, so
   * a request naming one foreign file does not partially apply the rest. The composite
   * foreign key is the backstop: even if this validation were removed, a cross-organization
   * membership row is a 23503.
   */
  async replaceFiles(orgId: string, id: string, input: ReplaceKnowledgeBaseFiles, revision: number, context: Context) {
    const config = env();
    return this.database.db.transaction(async (tx) => {
      const row = await this.lockLive(tx, orgId, id);
      if (row.revision !== revision) throw Errors.preconditionFailed({ currentRevision: row.revision });

      await tx.delete(knowledgeBaseFiles)
        .where(and(eq(knowledgeBaseFiles.orgId, orgId), eq(knowledgeBaseFiles.knowledgeBaseId, id)));
      await this.writeMembership(tx, orgId, id, input.fileIds, context, config.KNOWLEDGE_BASE_MAX_FILES);

      const [updated] = await tx.update(knowledgeBases).set({
        revision: row.revision + 1,
        // Membership changed, so whatever was indexed no longer describes this Knowledge
        // Base. An empty membership is `empty`; a non-empty one is `stale` until
        // `enqueueIndex` below commits the job and moves it to `indexing`.
        indexStatus: input.fileIds.length === 0 ? "empty" : "stale",
        indexErrorCode: null,
        indexErrorMessage: null,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.id, id))).returning();

      await this.audit(tx, context, orgId, id, "knowledge_base.files_replaced", { fileCount: input.fileIds.length });
      await emitPlatformEvent(tx, {
        orgId, type: "knowledge_base.files_replaced", aggregateId: id,
        payload: { id, fileCount: input.fileIds.length },
      });
      if (input.fileIds.length > 0) await this.enqueueIndex(tx, orgId, id);
      return { ...presentKnowledgeBase(updated!), files: await this.membersTx(tx, orgId, id) };
    });
  }

  private async writeMembership(
    tx: Transaction, orgId: string, knowledgeBaseId: string,
    fileIds: readonly string[], context: Context, maxFiles: number,
  ): Promise<void> {
    // De-duplicated in request order: the same file named twice is one membership, and
    // rejecting the request instead would be pedantry about a harmless client mistake.
    const unique = [...new Set(fileIds)];
    if (unique.length > maxFiles) {
      throw Errors.validation({ fileIds: `A Knowledge Base may contain at most ${maxFiles} files.` });
    }
    if (unique.length === 0) {
      await this.refreshFileCount(tx, orgId, knowledgeBaseId);
      return;
    }

    const owned = await tx.select({ id: files.id, status: files.status, processingVersion: files.processingVersion })
      .from(files)
      .where(and(eq(files.orgId, orgId), inArray(files.id, unique), isNull(files.deletedAt)));
    const byId = new Map(owned.map((file) => [file.id, file]));

    const missing = unique.filter((fileId) => !byId.has(fileId));
    if (missing.length > 0) {
      // Foreign and nonexistent ids produce the same message and the same shape. Reporting
      // "this one belongs to another organization" would confirm it exists.
      throw Errors.validation({ fileIds: `Unknown file(s): ${missing.slice(0, 5).join(", ")}` });
    }
    const notReady = unique.filter((fileId) => byId.get(fileId)!.status !== "ready");
    if (notReady.length > 0) {
      throw Errors.conflict("FILE_NOT_READY",
        "Every file must finish processing before it can be added to a Knowledge Base.",
        { fileIds: notReady.slice(0, 5) });
    }

    await tx.insert(knowledgeBaseFiles).values(unique.map((fileId, position) => ({
      orgId, knowledgeBaseId, fileId, position,
      addedByUserId: context.principal.authType === "session" ? context.principal.actorId : null,
    })));
    await this.refreshFileCount(tx, orgId, knowledgeBaseId);
  }

  private async refreshFileCount(tx: Transaction, orgId: string, knowledgeBaseId: string): Promise<void> {
    // Recomputed from the membership rows rather than incremented, so the denormalized
    // count cannot drift away from the table it summarizes.
    await tx.update(knowledgeBases).set({
      fileCount: sql`(SELECT count(*)::int FROM knowledge_base_files
                      WHERE org_id = ${orgId} AND knowledge_base_id = ${knowledgeBaseId})`,
    }).where(and(eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.id, knowledgeBaseId)));
  }

  private async membersTx(tx: Transaction, orgId: string, knowledgeBaseId: string) {
    const rows = await tx
      .select({ fileId: knowledgeBaseFiles.fileId, name: files.name, status: files.status,
        sizeBytes: files.sizeBytes, mimeType: files.mimeType, chunkCount: files.chunkCount })
      .from(knowledgeBaseFiles)
      .innerJoin(files, and(eq(files.orgId, knowledgeBaseFiles.orgId), eq(files.id, knowledgeBaseFiles.fileId)))
      .where(and(eq(knowledgeBaseFiles.orgId, orgId), eq(knowledgeBaseFiles.knowledgeBaseId, knowledgeBaseId)))
      .orderBy(asc(knowledgeBaseFiles.position), asc(knowledgeBaseFiles.fileId));
    return rows.map((row) => ({
      id: row.fileId, name: row.name, status: row.status,
      sizeBytes: row.sizeBytes, mimeType: row.mimeType, chunkCount: row.chunkCount, indexStale: true,
    }));
  }

  /**
   * Deletes the Knowledge Base. Member Files survive -- only the membership is removed.
   *
   * A Knowledge Base is a grouping, not an owner: deleting one must never destroy documents
   * the customer uploaded and may have in other Knowledge Bases. A Query Tool still
   * referencing it blocks the delete, because the alternative is an Assistant silently
   * losing the ability to answer with no signal that anything changed.
   */
  async remove(orgId: string, id: string, context: Context) {
    await this.database.db.transaction(async (tx) => {
      const row = await this.lockLive(tx, orgId, id);

      const [referencing] = await tx.select({ toolId: queryToolKnowledgeBases.toolId })
        .from(queryToolKnowledgeBases)
        .where(and(eq(queryToolKnowledgeBases.orgId, orgId), eq(queryToolKnowledgeBases.knowledgeBaseId, id)))
        .orderBy(asc(queryToolKnowledgeBases.toolId)).limit(1);
      if (referencing) {
        throw Errors.conflict("KNOWLEDGE_BASE_IN_USE",
          "This Knowledge Base is used by a Query Tool. Detach it there first.",
          { knowledgeBaseId: id, toolId: referencing.toolId, usage: "query_tool" });
      }

      await tx.delete(knowledgeBaseFiles)
        .where(and(eq(knowledgeBaseFiles.orgId, orgId), eq(knowledgeBaseFiles.knowledgeBaseId, id)));
      await tx.update(knowledgeBases).set({
        status: "deleted", deletedAt: sql`clock_timestamp()`,
        fileCount: 0, indexStatus: "empty", indexedChunkCount: 0,
        revision: row.revision + 1, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.id, id)));

      await this.audit(tx, context, orgId, id, "knowledge_base.deleted", {});
      await emitPlatformEvent(tx, { orgId, type: "knowledge_base.deleted", aggregateId: id, payload: { id } });
    });
  }

  /** Queues a (re)index. Safe to call repeatedly: the consumer converges on current state. */
  async requestIndex(orgId: string, id: string, context: Context) {
    return this.database.db.transaction(async (tx) => {
      const row = await this.lockLive(tx, orgId, id);
      if (row.fileCount === 0) {
        throw Errors.conflict("KNOWLEDGE_BASE_EMPTY", "Add at least one file before indexing.");
      }
      await this.enqueueIndex(tx, orgId, id);
      await this.audit(tx, context, orgId, id, "knowledge_base.index.requested", {});
      const [current] = await tx.select().from(knowledgeBases).where(eq(knowledgeBases.id, id));
      return presentKnowledgeBase(current!);
    });
  }

  /**
   * Queues the index job AND records that indexing is under way.
   *
   * Both, in one transaction, because `indexing` is a claim about durable state: the job is
   * committed here, so the work will happen. Leaving the row `stale` until a worker picked
   * the job up made the status a description of what some process happened to be doing at
   * that instant rather than of what the system had committed to -- and a dashboard
   * watching for movement saw none, because nothing was moving yet.
   */
  private async enqueueIndex(tx: Transaction, orgId: string, knowledgeBaseId: string): Promise<void> {
    // Inserted inside the caller's transaction rather than through DurableJobService, which
    // opens its own: a job that committed while the membership change rolled back would
    // index a state that never existed.
    await tx.execute(sql`
      INSERT INTO durable_jobs (id, org_id, kind, payload, max_attempts)
      VALUES (${newId("durableJob")}, ${orgId}, ${KNOWLEDGE_BASE_INDEX_JOB_KIND},
              ${JSON.stringify({ knowledgeBaseId })}::jsonb, 5)
    `);
    await tx.update(knowledgeBases).set({
      indexStatus: "indexing", indexErrorCode: null, indexErrorMessage: null,
      updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.id, knowledgeBaseId)));
  }

  private async requireLive(orgId: string, id: string): Promise<KnowledgeBaseRow> {
    const [row] = await this.database.db.select().from(knowledgeBases)
      .where(and(eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.id, id), isNull(knowledgeBases.deletedAt)));
    if (!row) throw Errors.notFound("knowledge_base");
    return row;
  }

  private async lockLive(tx: Transaction, orgId: string, id: string): Promise<KnowledgeBaseRow> {
    const [row] = await tx.select().from(knowledgeBases)
      .where(and(eq(knowledgeBases.orgId, orgId), eq(knowledgeBases.id, id), isNull(knowledgeBases.deletedAt)))
      .for("update");
    if (!row) throw Errors.notFound("knowledge_base");
    return row;
  }

  private async audit(
    tx: Transaction, context: Context, orgId: string, id: string,
    action: string, metadata: Record<string, unknown>,
  ): Promise<void> {
    await tx.insert(auditEvents).values({
      id: newId("audit"), orgId,
      actorType: context.principal.authType === "session" ? "user" : "api_key",
      actorId: context.principal.actorId,
      action, resourceType: "knowledge_base", resourceId: id,
      requestId: context.requestId,
      metadata,
    });
  }
}
