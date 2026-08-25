import { Injectable } from "@nestjs/common";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import {
  assistantDraftFiles,
  assistantDraftInlineTools,
  assistantDraftToolBindings,
  assistantDrafts,
  assistantFiles,
  assistantInlineTools,
  assistantToolBindings,
  assistants,
  auditEvents,
  tools,
  toolVersions,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { canonicalJson } from "../../common/security/canonical-json.js";
import { newId } from "../../common/security/ids.js";
import type { AssistantToolBindingInput } from "./assistant-tool-binding.schemas.js";
import type { PublicAssistantToolRefInput } from "./public-assistant.schemas.js";
import type { PublicAssistantToolRef } from "./public-assistant.types.js";
import type { AssistantToolBindingEntity } from "./assistant-tool-binding.types.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import type { AssistantScopedEventType } from "../../common/events/event-catalog.js";

type WriteContext = { principal: Principal; requestId?: string };
type AssistantRow = typeof assistants.$inferSelect;
type DraftRow = typeof assistantDrafts.$inferSelect;
type BindingRow = typeof assistantToolBindings.$inferSelect | typeof assistantDraftToolBindings.$inferSelect;

function actor(context: WriteContext) {
  return {
    actorType: context.principal.authType === "session" ? "user" : "api_key",
    actorId: context.principal.actorId,
  };
}

@Injectable()
export class AssistantToolBindingService {
  constructor(private readonly database: Database) {}

  async list(orgId: string, assistantId: string, principal: Principal): Promise<{ items: AssistantToolBindingEntity[]; revision: number }> {
    const userId = principal.userId;
    const [assistant] = await this.database.db.select().from(assistants)
      .where(and(eq(assistants.id, assistantId), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
      .limit(1);
    if (!assistant) throw Errors.notFound("assistant");

    let draft: DraftRow | undefined;
    if (userId) {
      [draft] = await this.database.db.select().from(assistantDrafts)
        .where(and(eq(assistantDrafts.orgId, orgId), eq(assistantDrafts.assistantId, assistantId), eq(assistantDrafts.userId, userId)))
        .limit(1);
    }

    const rows = draft?.toolBindingsInitialized
      ? await this.database.db.select().from(assistantDraftToolBindings)
        .where(and(eq(assistantDraftToolBindings.orgId, orgId), eq(assistantDraftToolBindings.draftId, draft.id)))
        .orderBy(asc(assistantDraftToolBindings.position), asc(assistantDraftToolBindings.toolId))
      : await this.database.db.select().from(assistantToolBindings)
        .where(and(eq(assistantToolBindings.orgId, orgId), eq(assistantToolBindings.assistantId, assistantId)))
        .orderBy(asc(assistantToolBindings.position), asc(assistantToolBindings.toolId));

    return {
      items: await this.resolveRows(orgId, rows),
      revision: draft?.revision ?? assistant.revision,
    };
  }

  async replace(
    orgId: string,
    assistantId: string,
    input: readonly AssistantToolBindingInput[],
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<{ items: AssistantToolBindingEntity[]; revision: number }> {
    const userId = context.principal.userId;
    if (!userId) throw Errors.forbidden("Editing Assistant tool bindings requires a dashboard user identity.");

    await this.database.db.transaction(async (tx) => {
      const [parent] = await tx.select().from(assistants)
        .where(and(eq(assistants.id, assistantId), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1).for("share");
      if (!parent) throw Errors.notFound("assistant");

      let [draft] = await tx.select().from(assistantDrafts)
        .where(and(eq(assistantDrafts.orgId, orgId), eq(assistantDrafts.assistantId, assistantId), eq(assistantDrafts.userId, userId)))
        .limit(1).for("update");
      const currentRevision = draft?.revision ?? parent.revision;
      if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision });
      }

      const normalized = input.map((binding) => ({
        toolId: binding.toolId,
        versionMode: binding.versionMode,
        toolVersionId: binding.versionMode === "pinned" ? binding.toolVersionId! : null,
      }));
      await this.assertDependenciesTx(tx, orgId, normalized);

      const currentRows = draft?.toolBindingsInitialized
        ? await tx.select().from(assistantDraftToolBindings)
          .where(and(eq(assistantDraftToolBindings.orgId, orgId), eq(assistantDraftToolBindings.draftId, draft.id)))
          .orderBy(asc(assistantDraftToolBindings.position), asc(assistantDraftToolBindings.toolId))
        : await tx.select().from(assistantToolBindings)
          .where(and(eq(assistantToolBindings.orgId, orgId), eq(assistantToolBindings.assistantId, assistantId)))
          .orderBy(asc(assistantToolBindings.position), asc(assistantToolBindings.toolId));
      const currentComparable = currentRows.map((row) => ({ toolId: row.toolId, versionMode: row.versionMode, toolVersionId: row.toolVersionId }));
      if (canonicalJson(currentComparable) === canonicalJson(normalized)) return;

      const now = new Date();
      if (!draft) {
        draft = await this.createDraftFromParent(tx, orgId, parent, userId, currentRevision + 1, now);
      } else {
        const updated = await tx.update(assistantDrafts).set({
          toolBindingsInitialized: true,
          revision: draft.revision + 1,
          updatedAt: now,
        }).where(and(eq(assistantDrafts.id, draft.id), eq(assistantDrafts.revision, draft.revision)))
          .returning();
        if (updated.length !== 1) throw Errors.preconditionFailed({ expectedRevision: draft.revision });
        draft = updated[0];
      }

      await tx.delete(assistantDraftToolBindings).where(and(
        eq(assistantDraftToolBindings.orgId, orgId),
        eq(assistantDraftToolBindings.draftId, draft!.id),
      ));
      if (normalized.length) {
        await tx.insert(assistantDraftToolBindings).values(normalized.map((binding, position) => ({
          orgId,
          assistantId,
          draftId: draft!.id,
          toolId: binding.toolId,
          versionMode: binding.versionMode,
          toolVersionId: binding.toolVersionId,
          position,
          createdAt: now,
          updatedAt: now,
        })));
      }

      await this.appendEvents(tx, context, orgId, "assistant.tool_bindings.updated", assistantId, {
        draftId: draft!.id,
        draftRevision: draft!.revision,
        count: normalized.length,
        bindings: normalized,
      });
    });

    return this.list(orgId, assistantId, context.principal);
  }

  private async createDraftFromParent(
    tx: any,
    orgId: string,
    parent: AssistantRow,
    userId: string,
    revision: number,
    now: Date,
  ): Promise<DraftRow> {
    const draftId = newId("assistantDraft");
    const [draft] = await tx.insert(assistantDrafts).values({
      id: draftId,
      orgId,
      assistantId: parent.id,
      userId,
      actorKey: `user:${userId}`,
      basedOnVersionId: parent.publishedVersionId,
      revision,
      name: parent.name,
      transcriber: parent.transcriber,
      model: parent.model,
      voice: parent.voice,
      analysis: parent.analysis,
      advanced: parent.advanced,
      serverUrlSecretMode: "inherit",
      toolBindingsInitialized: true,
      createdAt: now,
      updatedAt: now,
    }).returning();

    const [inlineTools, files] = await Promise.all([
      tx.select().from(assistantInlineTools)
        .where(and(eq(assistantInlineTools.orgId, orgId), eq(assistantInlineTools.assistantId, parent.id)))
        .orderBy(asc(assistantInlineTools.position), asc(assistantInlineTools.id)),
      tx.select().from(assistantFiles)
        .where(and(eq(assistantFiles.orgId, orgId), eq(assistantFiles.assistantId, parent.id)))
        .orderBy(asc(assistantFiles.position), asc(assistantFiles.fileId)),
    ]);
    if (inlineTools.length) {
      await tx.insert(assistantDraftInlineTools).values(inlineTools.map((tool: any) => ({
        id: tool.id,
        orgId,
        assistantId: parent.id,
        draftId,
        type: tool.type,
        name: tool.name,
        description: tool.description,
        enabled: tool.enabled,
        functionName: tool.functionName,
        destNumber: tool.destNumber,
        parameters: tool.parameters,
        position: tool.position,
        createdAt: now,
        updatedAt: now,
      })));
    }
    if (files.length) {
      await tx.insert(assistantDraftFiles).values(files.map((file: any) => ({
        orgId,
        assistantId: parent.id,
        draftId,
        fileId: file.fileId,
        nameSnapshot: file.nameSnapshot,
        sizeSnapshot: file.sizeSnapshot,
        position: file.position,
        createdAt: now,
        updatedAt: now,
      })));
    }
    return draft;
  }

  async replaceSharedFromPublicTx(
    tx: any,
    orgId: string,
    assistantId: string,
    refs: readonly PublicAssistantToolRefInput[],
    now: Date,
  ): Promise<{ changed: boolean; bindings: { toolId: string; versionMode: "latest" | "pinned"; toolVersionId: string | null }[] }> {
    const normalized = await this.normalizePublicSelectionTx(tx, orgId, refs);
    const currentRows = await tx.select().from(assistantToolBindings)
      .where(and(eq(assistantToolBindings.orgId, orgId), eq(assistantToolBindings.assistantId, assistantId)))
      .orderBy(asc(assistantToolBindings.position), asc(assistantToolBindings.toolId));
    const current = currentRows.map((row: typeof assistantToolBindings.$inferSelect) => ({
      toolId: row.toolId,
      versionMode: row.versionMode,
      toolVersionId: row.toolVersionId,
    }));

    if (canonicalJson(current) === canonicalJson(normalized)) {
      return { changed: false, bindings: normalized };
    }

    await tx.delete(assistantToolBindings).where(and(
      eq(assistantToolBindings.orgId, orgId),
      eq(assistantToolBindings.assistantId, assistantId),
    ));
    if (normalized.length) {
      await tx.insert(assistantToolBindings).values(normalized.map((binding, position) => ({
        orgId,
        assistantId,
        toolId: binding.toolId,
        versionMode: binding.versionMode,
        toolVersionId: binding.toolVersionId,
        position,
        createdAt: now,
        updatedAt: now,
      })));
    }
    return { changed: true, bindings: normalized };
  }

  async publicSelectionsForAssistants(
    orgId: string,
    assistantIds: readonly string[],
  ): Promise<Map<string, { toolIds: string[]; toolRefs: PublicAssistantToolRef[] }>> {
    const result = new Map<string, { toolIds: string[]; toolRefs: PublicAssistantToolRef[] }>();
    for (const assistantId of assistantIds) result.set(assistantId, { toolIds: [], toolRefs: [] });
    if (!assistantIds.length) return result;

    const rows = await this.database.db.select().from(assistantToolBindings)
      .where(and(eq(assistantToolBindings.orgId, orgId), inArray(assistantToolBindings.assistantId, [...assistantIds])))
      .orderBy(asc(assistantToolBindings.assistantId), asc(assistantToolBindings.position), asc(assistantToolBindings.toolId));
    const pinnedIds = [...new Set(rows.flatMap((row) => row.toolVersionId ? [row.toolVersionId] : []))];
    const versions = pinnedIds.length
      ? await this.database.db.select({ id: toolVersions.id, toolId: toolVersions.toolId, label: toolVersions.label })
        .from(toolVersions)
        .where(and(eq(toolVersions.orgId, orgId), inArray(toolVersions.id, pinnedIds)))
      : [];
    const versionById = new Map(versions.map((version) => [version.id, version]));

    for (const row of rows) {
      const item = result.get(row.assistantId);
      if (!item) continue;
      item.toolIds.push(row.toolId);
      if (row.versionMode === "latest") {
        item.toolRefs.push({ toolId: row.toolId });
        continue;
      }
      const version = row.toolVersionId ? versionById.get(row.toolVersionId) : undefined;
      if (!version || version.toolId !== row.toolId) {
        throw new ApiError(500, "ASSISTANT_TOOL_BINDING_BROKEN", "Assistant Tool binding references an unavailable pinned Tool version.", {
          assistantId: row.assistantId,
          toolId: row.toolId,
          toolVersionId: row.toolVersionId,
        });
      }
      item.toolRefs.push({ toolId: row.toolId, version: version.label });
    }
    return result;
  }

  async normalizePublicSelectionTx(
    tx: any,
    orgId: string,
    refs: readonly PublicAssistantToolRefInput[],
  ): Promise<{ toolId: string; versionMode: "latest" | "pinned"; toolVersionId: string | null }[]> {
    if (!refs.length) return [];
    const seen = new Set<string>();
    for (const ref of refs) {
      if (seen.has(ref.toolId)) {
        throw Errors.validation({ toolRefs: `Tool ${ref.toolId} is referenced more than once.` });
      }
      seen.add(ref.toolId);
    }

    const toolIds = [...seen].sort();
    const toolRows = await tx.select({ id: tools.id, publishedVersionId: tools.publishedVersionId })
      .from(tools)
      .where(and(eq(tools.orgId, orgId), inArray(tools.id, toolIds), isNull(tools.deletedAt)))
      .orderBy(asc(tools.id))
      .for("share");
    const toolsById = new Map<string, any>(toolRows.map((tool: any) => [tool.id, tool]));
    for (const toolId of toolIds) {
      const tool = toolsById.get(toolId);
      if (!tool) throw Errors.notFound("tool");
      if (!tool.publishedVersionId) {
        throw Errors.conflict("TOOL_NOT_PUBLISHED", "Only Tools with at least one published version can be attached to an Assistant.", { toolId });
      }
    }

    const pinnedRefs = refs.filter((ref): ref is PublicAssistantToolRefInput & { version: string } => ref.version !== undefined);
    const versionRows = pinnedRefs.length
      ? await tx.select({ id: toolVersions.id, toolId: toolVersions.toolId, label: toolVersions.label })
        .from(toolVersions)
        .where(and(
          eq(toolVersions.orgId, orgId),
          or(...pinnedRefs.map((ref) => and(eq(toolVersions.toolId, ref.toolId), eq(toolVersions.label, ref.version))))!,
        ))
        .orderBy(asc(toolVersions.toolId), asc(toolVersions.versionNumber))
        .for("share")
      : [];
    const pinnedByKey = new Map(versionRows.map((version: { id: string; toolId: string; label: string }) => [`${version.toolId}\u0000${version.label}`, version.id]));

    return refs.map((ref) => {
      if (ref.version === undefined) {
        return { toolId: ref.toolId, versionMode: "latest" as const, toolVersionId: null };
      }
      const toolVersionId = pinnedByKey.get(`${ref.toolId}\u0000${ref.version}`);
      if (!toolVersionId) {
        throw Errors.validation({
          toolRefs: `Published Tool version ${ref.version} was not found for Tool ${ref.toolId}.`,
        });
      }
      return { toolId: ref.toolId, versionMode: "pinned" as const, toolVersionId: toolVersionId as string };
    });
  }

  async assertDependenciesTx(
    tx: any,
    orgId: string,
    bindings: readonly { toolId: string; versionMode: "latest" | "pinned"; toolVersionId: string | null }[],
  ): Promise<void> {
    if (!bindings.length) return;
    const toolIds = [...new Set(bindings.map((binding) => binding.toolId))].sort();
    const toolRows = await tx.select({ id: tools.id, publishedVersionId: tools.publishedVersionId }).from(tools)
      .where(and(eq(tools.orgId, orgId), inArray(tools.id, toolIds), isNull(tools.deletedAt)))
      .orderBy(asc(tools.id))
      .for("share");
    const byId = new Map<string, any>(toolRows.map((tool: any) => [tool.id, tool]));
    for (const toolId of toolIds) {
      const tool = byId.get(toolId);
      if (!tool) throw Errors.notFound("tool");
      if (!tool.publishedVersionId) {
        throw Errors.conflict("TOOL_NOT_PUBLISHED", "Only Tools with at least one published version can be attached to an Assistant.", { toolId });
      }
    }

    const pinnedIds = [...new Set(bindings.flatMap((binding) => binding.toolVersionId ? [binding.toolVersionId] : []))].sort();
    if (!pinnedIds.length) return;
    const versionRows = await tx.select({ id: toolVersions.id, toolId: toolVersions.toolId }).from(toolVersions)
      .where(and(eq(toolVersions.orgId, orgId), inArray(toolVersions.id, pinnedIds)))
      .orderBy(asc(toolVersions.id))
      .for("share");
    const versionsById = new Map(versionRows.map((version: any) => [version.id, version.toolId]));
    for (const binding of bindings) {
      if (binding.versionMode !== "pinned" || !binding.toolVersionId) continue;
      if (versionsById.get(binding.toolVersionId) !== binding.toolId) {
        throw Errors.conflict("TOOL_VERSION_MISMATCH", "Pinned Tool version does not belong to the selected Tool.", {
          toolId: binding.toolId,
          toolVersionId: binding.toolVersionId,
        });
      }
    }
  }

  private async resolveRows(orgId: string, rows: readonly BindingRow[]): Promise<AssistantToolBindingEntity[]> {
    if (!rows.length) return [];
    const toolIds = [...new Set(rows.map((row) => row.toolId))];
    const versionIds = [...new Set(rows.flatMap((row) => row.toolVersionId ? [row.toolVersionId] : []))];
    const [toolRows, pinnedRows] = await Promise.all([
      this.database.db.select({ id: tools.id, publishedVersionId: tools.publishedVersionId }).from(tools)
        .where(and(eq(tools.orgId, orgId), inArray(tools.id, toolIds), isNull(tools.deletedAt))),
      versionIds.length
        ? this.database.db.select({ id: toolVersions.id, toolId: toolVersions.toolId, label: toolVersions.label }).from(toolVersions)
          .where(and(eq(toolVersions.orgId, orgId), inArray(toolVersions.id, versionIds)))
        : Promise.resolve([] as { id: string; toolId: string; label: string }[]),
    ]);
    const currentIds = [...new Set(toolRows.flatMap((tool) => tool.publishedVersionId ? [tool.publishedVersionId] : []))];
    const currentRows = currentIds.length
      ? await this.database.db.select({ id: toolVersions.id, toolId: toolVersions.toolId, label: toolVersions.label }).from(toolVersions)
        .where(and(eq(toolVersions.orgId, orgId), inArray(toolVersions.id, currentIds)))
      : [];
    const currentByTool = new Map(currentRows.map((version) => [version.toolId, version]));
    const pinnedById = new Map(pinnedRows.map((version) => [version.id, version]));

    return rows.map((row) => {
      const resolved = row.versionMode === "latest"
        ? currentByTool.get(row.toolId)
        : (row.toolVersionId ? pinnedById.get(row.toolVersionId) : undefined);
      if (!resolved) {
        throw new ApiError(500, "ASSISTANT_TOOL_BINDING_BROKEN", "Assistant Tool binding cannot resolve a published Tool version.", {
          toolId: row.toolId,
          toolVersionId: row.toolVersionId,
        });
      }
      return {
        toolId: row.toolId,
        versionMode: row.versionMode,
        toolVersionId: row.toolVersionId,
        resolvedVersionId: resolved.id,
        resolvedVersionLabel: resolved.label,
      };
    });
  }

  private async appendEvents(
    tx: any,
    context: WriteContext,
    orgId: string,
    action: AssistantScopedEventType,
    assistantId: string,
    metadata: Record<string, unknown>,
  ) {
    const who = actor(context);
    await tx.insert(auditEvents).values({
      id: newId("audit"),
      orgId,
      actorType: who.actorType,
      actorId: who.actorId,
      action,
      resourceType: "assistant",
      resourceId: assistantId,
      requestId: context.requestId,
      metadata,
    });
    await emitPlatformEvent(tx, {
      orgId,
      type: action,
      aggregateId: assistantId,
      routingAssistantId: assistantId,
      payload: { assistantId, ...metadata },
    });
  }
}
