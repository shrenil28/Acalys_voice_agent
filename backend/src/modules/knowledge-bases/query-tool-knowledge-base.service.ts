import { Injectable } from "@nestjs/common";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { auditEvents, knowledgeBases, queryToolKnowledgeBases, tools } from "../../common/db/schema.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import { Errors } from "../../common/errors/api-error.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import type { Principal } from "../../common/http/request-context.js";
import { newId } from "../../common/security/ids.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Context = { principal: Principal; requestId?: string };

/**
 * The Query Tool -> Knowledge Base edge.
 *
 * This is the ONLY way a Knowledge Base reaches an Assistant. Acalys models "an Assistant
 * can use this capability" exactly once, as an Assistant->Tool binding, and that binding is
 * already versioned, snapshotted and frozen for Call reproducibility. So the chain is
 *
 *     File --> Knowledge Base --> Query Tool --> Assistant
 *
 * and this service owns the third arrow. It deliberately does not touch the Tool's own
 * draft/publish machinery: the reference rows it writes are organization-level referential
 * truth, enforced by composite foreign keys, and they are what Knowledge Base deletion
 * consults before allowing a Knowledge Base to disappear from under a live Assistant.
 */
@Injectable()
export class QueryToolKnowledgeBaseService {
  constructor(private readonly database: Database) {}

  async list(orgId: string, toolId: string) {
    await this.requireQueryTool(this.database.db, orgId, toolId);
    const rows = await this.database.db
      .select({
        id: knowledgeBases.id,
        name: knowledgeBases.name,
        description: knowledgeBases.description,
        indexStatus: knowledgeBases.indexStatus,
        fileCount: knowledgeBases.fileCount,
        indexedChunkCount: knowledgeBases.indexedChunkCount,
        position: queryToolKnowledgeBases.position,
      })
      .from(queryToolKnowledgeBases)
      .innerJoin(knowledgeBases, and(
        eq(knowledgeBases.orgId, queryToolKnowledgeBases.orgId),
        eq(knowledgeBases.id, queryToolKnowledgeBases.knowledgeBaseId)))
      .where(and(eq(queryToolKnowledgeBases.orgId, orgId), eq(queryToolKnowledgeBases.toolId, toolId)))
      .orderBy(asc(queryToolKnowledgeBases.position));
    return { items: rows };
  }

  /**
   * Exact-set replacement, transactionally.
   *
   * The dashboard edits this as one list the user sees in full and saves once. Modelling it
   * as attach/detach calls would make "half the Knowledge Bases attached" a state a failed
   * save could leave behind, on a Tool an Assistant is actively using.
   */
  async replace(orgId: string, toolId: string, knowledgeBaseIds: readonly string[], context: Context) {
    const unique = [...new Set(knowledgeBaseIds)];
    if (unique.length > 50) {
      throw Errors.validation({ knowledgeBaseIds: "A Query Tool may reference at most 50 Knowledge Bases." });
    }

    try {
      return await this.database.db.transaction(async (tx) => {
        // Locked for the duration, so a concurrent Tool deletion cannot commit between the
        // ownership check and the reference write.
        await this.requireQueryTool(tx, orgId, toolId, { lock: true });

        if (unique.length > 0) {
          const owned = await tx.select({ id: knowledgeBases.id }).from(knowledgeBases)
            .where(and(eq(knowledgeBases.orgId, orgId), inArray(knowledgeBases.id, unique),
              isNull(knowledgeBases.deletedAt)));
          const found = new Set(owned.map((row) => row.id));
          const missing = unique.filter((id) => !found.has(id));
          if (missing.length > 0) {
            // Foreign and nonexistent ids are reported identically, so this is not an oracle.
            throw Errors.validation({ knowledgeBaseIds: `Unknown Knowledge Base(s): ${missing.slice(0, 5).join(", ")}` });
          }
        }

        await tx.delete(queryToolKnowledgeBases)
          .where(and(eq(queryToolKnowledgeBases.orgId, orgId), eq(queryToolKnowledgeBases.toolId, toolId)));
        if (unique.length > 0) {
          await tx.insert(queryToolKnowledgeBases).values(unique.map((knowledgeBaseId, position) => ({
            orgId, toolId, knowledgeBaseId, position,
            createdByUserId: context.principal.authType === "session" ? context.principal.actorId : null,
          })));
        }

        await tx.insert(auditEvents).values({
          id: newId("audit"), orgId,
          actorType: context.principal.authType === "session" ? "user" : "api_key",
          actorId: context.principal.actorId,
          action: "tool.knowledge_bases.updated", resourceType: "tool", resourceId: toolId,
          requestId: context.requestId,
          metadata: { knowledgeBaseCount: unique.length },
        });
        // A Query Tool's references are Tool configuration, so this is a Tool change. There
        // is deliberately no separate knowledge-base-binding event: subscribers would then
        // have to know which of two events for one state change was authoritative.
        await emitPlatformEvent(tx, {
          orgId, type: "tool.updated", aggregateId: toolId,
          payload: { id: toolId, changed: "knowledgeBases", knowledgeBaseCount: unique.length },
        });
        return unique;
      }).then(() => this.list(orgId, toolId));
    } catch (error) {
      // The composite FK is the backstop behind the ownership check above: a cross-
      // organization reference is a 23503 even if that check were removed.
      if (isPostgresConstraint(error, "23503", ["query_tool_knowledge_bases_org_kb_fkey"])) {
        throw Errors.validation({ knowledgeBaseIds: "Unknown Knowledge Base(s)." });
      }
      throw error;
    }
  }

  /**
   * Resolves the Tool and proves it is a Query Tool in this organization.
   *
   * A non-query Tool is a 409 rather than a 404: the Tool genuinely exists and the caller
   * can see it, so pretending otherwise would be a confusing lie rather than a protection.
   */
  private async requireQueryTool(
    executor: Database["db"] | Transaction,
    orgId: string,
    toolId: string,
    options: { lock?: boolean } = {},
  ): Promise<void> {
    const query = executor.select({ apiType: tools.apiType }).from(tools)
      .where(and(eq(tools.orgId, orgId), eq(tools.id, toolId), isNull(tools.deletedAt)));
    const [row] = await (options.lock ? query.for("update") : query);
    if (!row) throw Errors.notFound("tool");
    if (row.apiType !== "query") {
      throw Errors.conflict("TOOL_NOT_QUERY_TYPE",
        "Only a Query Tool can reference Knowledge Bases.", { apiType: row.apiType });
    }
  }

  /** Referencing Tools for a Knowledge Base, used by the dashboard to explain a blocked delete. */
  async referencingTools(orgId: string, knowledgeBaseId: string) {
    return this.database.db
      .select({ id: tools.id, name: tools.name })
      .from(queryToolKnowledgeBases)
      .innerJoin(tools, and(eq(tools.orgId, queryToolKnowledgeBases.orgId), eq(tools.id, queryToolKnowledgeBases.toolId)))
      .where(and(
        eq(queryToolKnowledgeBases.orgId, orgId),
        eq(queryToolKnowledgeBases.knowledgeBaseId, knowledgeBaseId),
        isNull(tools.deletedAt)))
      .orderBy(asc(tools.id));
  }
}
