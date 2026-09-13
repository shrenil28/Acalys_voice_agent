import {
  liveAdvancedFromSnapshot,
  snapshotArtifactPlan,
  snapshotReusableTools,
} from "./assistant-version.schemas.js";
import { Injectable } from "@nestjs/common";
import { and, asc, eq, inArray } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { assistantDraftActorKey, assistantVersionOrderKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import { Database } from "../../common/db/database.js";
import {
  assistantDraftFiles,
  assistantDraftInlineTools,
  assistantDraftSecrets,
  assistantDraftToolBindings,
  assistantDrafts,
  assistantStructuredOutputBindings,
  assistantToolBindings,
  auditEvents,
  toolVersions,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { newId } from "../../common/security/ids.js";
import {
  AdvancedConfigSchema,
  AnalysisConfigSchema,
  ModelConfigSchema,
  TranscriberConfigSchema,
  VoiceConfigSchema,
  mergeVoicePatch,
} from "./assistant.schemas.js";
import { assistantDraftSecretAad } from "./assistant-secret-aad.js";
import {
  runtimeServerSnapshotToInput,
  toStoredRuntimeServerConfig,
  upcastLegacyRuntimeServer,
  type RuntimeServerSnapshot,
} from "./runtime-server.schemas.js";
import type { CreatePublicAssistantDraftInput } from "./assistant-draft.schemas.js";
import type { PublicAssistantDraftEntity } from "./assistant-draft.types.js";
import { AssistantToolBindingService } from "./assistant-tool-binding.service.js";
import { StructuredOutputBindingService } from "../structured-outputs/structured-output-binding.service.js";
import { AssistantVersionService } from "./assistant-version.service.js";
import { splitPublicAssistantInput, type PublicAssistantToolRefInput } from "./public-assistant.schemas.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";

export type AssistantDraftWriteContext = {
  principal: Principal;
  requestId?: string;
};

type NormalizedToolBinding = {
  toolId: string;
  versionMode: "latest" | "pinned";
  toolVersionId: string | null;
};

@Injectable()
export class AssistantDraftService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    private readonly versions: AssistantVersionService,
    private readonly toolBindings: AssistantToolBindingService,
    private readonly structuredOutputBindings: StructuredOutputBindingService,
  ) {}

  /**
   * Create the API caller's first-class draft.
   *
   * The draft is forked from a published Assistant version. If baseVersion is omitted and the
   * Assistant has never been published, a baseline version is established in this same
   * transaction. One API key owns at most one draft per Assistant through its immutable actor
   * slot; duplicate create calls return a deterministic 409 with the existing draft id.
   */
  async createPublic(
    orgId: string,
    assistantId: string,
    input: CreatePublicAssistantDraftInput,
    context: AssistantDraftWriteContext,
  ): Promise<{ entity: PublicAssistantDraftEntity; revision: number }> {
    if (context.principal.authType !== "apiKey" || !context.principal.apiKeyId) {
      throw Errors.forbidden("Public Assistant drafts require API-key authentication.");
    }
    const actorKey = `api:${context.principal.apiKeyId}`;
    const { baseVersion, ...publicConfig } = input;
    const split = splitPublicAssistantInput(publicConfig);

    let result: { entity: PublicAssistantDraftEntity; revision: number } | undefined;
    await this.database.db.transaction(async (tx) => {
      // Acquire both keys in lexical order. Baseline creation uses the version lock as well;
      // re-acquiring a transaction-scoped advisory lock is safe and keeps the invariant local
      // to AssistantVersionService too.
      await lockTextKeys(tx, [
        assistantDraftActorKey(orgId, assistantId, actorKey),
        assistantVersionOrderKey(orgId, assistantId),
      ]);

      const [existing] = await tx.select({ id: assistantDrafts.id }).from(assistantDrafts)
        .where(and(
          eq(assistantDrafts.orgId, orgId),
          eq(assistantDrafts.assistantId, assistantId),
          eq(assistantDrafts.actorKey, actorKey),
        ))
        .limit(1)
        .for("update");
      if (existing) {
        throw new ApiError(409, "ASSISTANT_DRAFT_CONFLICT", "A draft already exists for this Assistant and API actor.", {
          existingDraftId: existing.id,
        });
      }

      const resolved = await this.versions.resolveDraftBaseTx(tx, orgId, assistantId, baseVersion, context);
      const { assistant, version, snapshot } = resolved;
      const now = new Date();
      const draftId = newId("assistantDraft");

      const nextTranscriber = split.assistant.transcriber
        ? TranscriberConfigSchema.parse({ ...snapshot.transcriber, ...split.assistant.transcriber })
        : snapshot.transcriber;
      const nextModel = split.assistant.model
        ? ModelConfigSchema.parse({ ...snapshot.model, ...split.assistant.model })
        : snapshot.model;
      const nextVoice = split.assistant.voice
        ? VoiceConfigSchema.parse(mergeVoicePatch(snapshot.voice, split.assistant.voice))
        : snapshot.voice;
      const nextAnalysis = split.assistant.analysis
        ? AnalysisConfigSchema.parse({ ...snapshot.analysis, ...split.assistant.analysis })
        : snapshot.analysis;

      let nextAdvanced = liveAdvancedFromSnapshot(snapshot.advanced);
      let replacementSecret: string | undefined;
      if (split.assistant.advanced) {
        const parsed = AdvancedConfigSchema.parse({
          ...snapshot.advanced,
          serverUrlSecret: "",
          ...split.assistant.advanced,
        });
        replacementSecret = parsed.serverUrlSecret || undefined;
        const { serverUrlSecret: _redacted, ...stored } = parsed;
        nextAdvanced = stored;
      }

      // A published version's Runtime Server configuration, upcast on read. Snapshots
      // taken before this model existed carry the destination as `advanced.serverUrl` and
      // nothing else; upcasting rather than failing is what keeps every historical version
      // restorable into a coherent working draft.
      // The snapshot form carries the credential IDENTITY alongside the configuration, but
      // the live column stores configuration only -- the credential is its own column so the
      // database can enforce same-org ownership. Converting through the input form strips it
      // and revalidates, rather than writing snapshot bytes straight into the live document.
      const snapshotRuntimeServer = (snapshot as { runtimeServer?: RuntimeServerSnapshot }).runtimeServer;
      const nextRuntimeServer = snapshotRuntimeServer
        ? toStoredRuntimeServerConfig(runtimeServerSnapshotToInput(snapshotRuntimeServer))
        : upcastLegacyRuntimeServer((snapshot.advanced as { serverUrl?: unknown } | undefined)?.serverUrl);

      const inlineTools = (split.assistant.tools ?? snapshot.tools).map((tool) => ({
        id: newId("assistantDraftTool"),
        type: tool.type,
        name: tool.name,
        description: tool.description,
        enabled: tool.enabled,
        functionName: tool.functionName ?? null,
        destNumber: tool.destNumber ?? null,
        parameters: tool.parameters ?? null,
      }));
      const files = split.assistant.files ?? snapshot.files;

      let reusableTools: NormalizedToolBinding[];
      if (split.reusableTools !== undefined) {
        reusableTools = await this.toolBindings.normalizePublicSelectionTx(tx, orgId, split.reusableTools);
      } else if (snapshotReusableTools(snapshot)) {
        reusableTools = snapshotReusableTools(snapshot)!;
        await this.toolBindings.assertDependenciesTx(tx, orgId, reusableTools);
      } else {
        // V1 Assistant snapshots predate first-class reusable Tool selection. Preserve the
        // currently materialized selection rather than interpreting historical absence as
        // "detach every reusable Tool".
        const current = await tx.select().from(assistantToolBindings)
          .where(and(
            eq(assistantToolBindings.orgId, orgId),
            eq(assistantToolBindings.assistantId, assistantId),
          ))
          .orderBy(asc(assistantToolBindings.position), asc(assistantToolBindings.toolId));
        reusableTools = current.map((binding: typeof assistantToolBindings.$inferSelect) => ({
          toolId: binding.toolId,
          versionMode: binding.versionMode,
          toolVersionId: binding.toolVersionId,
        }));
        await this.toolBindings.assertDependenciesTx(tx, orgId, reusableTools);
      }

      /**
       * The structured-output plan this draft starts from.
       *
       * From the base version when that version froze one. A version published before artifact
       * plans existed froze nothing, so the currently materialized attachment is carried
       * instead -- creating a draft must never be a silent way to detach every structured
       * output the Assistant runs.
       */
      const basePlan = snapshotArtifactPlan(snapshot);
      const structuredOutputIds = basePlan
        ? basePlan.structuredOutputIds
        : (await tx.select({ structuredOutputId: assistantStructuredOutputBindings.structuredOutputId })
          .from(assistantStructuredOutputBindings)
          .where(and(
            eq(assistantStructuredOutputBindings.orgId, orgId),
            eq(assistantStructuredOutputBindings.assistantId, assistantId),
          ))
          .orderBy(asc(assistantStructuredOutputBindings.position), asc(assistantStructuredOutputBindings.structuredOutputId)))
          .map((row: { structuredOutputId: string }) => row.structuredOutputId);
      const inlineStructuredOutputs = basePlan ? basePlan.structuredOutputs : assistant.artifactPlanStructuredOutputs;

      const revision = assistant.revision + 1;
      const [draft] = await tx.insert(assistantDrafts).values({
        id: draftId,
        orgId,
        assistantId,
        userId: null,
        actorKey,
        createdBy: null,
        basedOnVersionId: version.id,
        baseVersionLabel: version.label,
        revision,
        name: split.assistant.name ?? snapshot.name,
        transcriber: nextTranscriber,
        model: nextModel,
        voice: nextVoice,
        analysis: nextAnalysis,
        advanced: nextAdvanced,
        runtimeServer: nextRuntimeServer,
        // The credential reference is frozen in the snapshot, but a credential deleted
        // since publication must not be silently reattached to a live draft; the caller
        // reattaches deliberately. Restoring configuration must never resurrect a
        // reference the organization has already revoked.
        runtimeServerCredentialId: null,
        serverUrlSecretMode: replacementSecret ? "replace" : "inherit",
        toolBindingsInitialized: true,
        artifactPlanStructuredOutputs: inlineStructuredOutputs,
        structuredOutputBindingsInitialized: true,
        createdAt: now,
        updatedAt: now,
      }).returning();
      if (!draft) throw new ApiError(500, "ASSISTANT_DRAFT_CREATE_FAILED", "Assistant draft could not be created.");

      if (inlineTools.length) {
        await tx.insert(assistantDraftInlineTools).values(inlineTools.map((tool, position) => ({
          ...tool,
          orgId,
          assistantId,
          draftId,
          position,
          createdAt: now,
          updatedAt: now,
        })));
      }
      if (files.length) {
        await tx.insert(assistantDraftFiles).values(files.map((file, position) => ({
          orgId,
          assistantId,
          draftId,
          fileId: file.id,
          nameSnapshot: file.name,
          sizeSnapshot: file.size,
          position,
          createdAt: now,
          updatedAt: now,
        })));
      }
      if (reusableTools.length) {
        await tx.insert(assistantDraftToolBindings).values(reusableTools.map((binding, position) => ({
          orgId,
          assistantId,
          draftId,
          toolId: binding.toolId,
          versionMode: binding.versionMode,
          toolVersionId: binding.toolVersionId,
          position,
          createdAt: now,
          updatedAt: now,
        })));
      }

      if (structuredOutputIds.length) {
        await this.structuredOutputBindings.assertOutputsExistTx(tx, orgId, structuredOutputIds, "artifactPlan.structuredOutputIds");
        await this.structuredOutputBindings.replaceDraftSelectionTx(
          tx, orgId, assistantId, draftId, structuredOutputIds, now,
        );
      }

      if (replacementSecret) {
        const encrypted = this.encryption.encrypt(replacementSecret, assistantDraftSecretAad(orgId, assistantId, draftId));
        await tx.insert(assistantDraftSecrets).values({
          draftId,
          orgId,
          assistantId,
          serverUrlSecretCiphertext: encrypted.ciphertext,
          serverUrlSecretIv: encrypted.iv,
          serverUrlSecretTag: encrypted.tag,
          keyVersion: encrypted.keyVersion,
          createdAt: now,
          updatedAt: now,
        });
      }

      const publicTools = await this.toPublicToolSelectionTx(tx, orgId, reusableTools);
      const eventMetadata = {
        draftId,
        baseVersion: version.label,
        baseVersionId: version.id,
        actorKey,
        revision,
      };
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: "api_key",
        actorId: context.principal.apiKeyId,
        action: "assistant.draft.created",
        resourceType: "assistant",
        resourceId: assistantId,
        requestId: context.requestId,
        metadata: eventMetadata,
      });
      await emitPlatformEvent(tx, {
        orgId,
        type: "assistant.draft.created",
        aggregateId: assistantId,
        routingAssistantId: assistantId,
        payload: { assistantId, ...eventMetadata },
      });

      result = {
        revision,
        entity: {
          id: draft.id,
          orgId,
          assistantId,
          baseVersion: version.label,
          createdBy: draft.createdBy,
          name: draft.name,
          transcriber: draft.transcriber,
          model: {
            ...draft.model,
            toolIds: publicTools.toolIds,
            toolRefs: publicTools.toolRefs,
          },
          voice: draft.voice,
          tools: inlineTools.map((tool) => ({
            id: tool.id,
            type: tool.type,
            name: tool.name,
            description: tool.description,
            enabled: tool.enabled,
            ...(tool.functionName ? { functionName: tool.functionName } : {}),
            ...(tool.destNumber ? { destNumber: tool.destNumber } : {}),
            ...(tool.parameters ? { parameters: tool.parameters } : {}),
          })),
          analysis: draft.analysis,
          advanced: { ...draft.advanced, serverUrlSecret: "" },
          files: files.map((file) => ({ id: file.id, name: file.name, size: file.size })),
          createdAt: draft.createdAt.toISOString(),
          updatedAt: draft.updatedAt.toISOString(),
        },
      };
    });

    if (!result) throw new ApiError(500, "ASSISTANT_DRAFT_CREATE_FAILED", "Assistant draft transaction completed without a result.");
    return result;
  }

  private async toPublicToolSelectionTx(
    tx: any,
    orgId: string,
    bindings: readonly NormalizedToolBinding[],
  ): Promise<{ toolIds: string[]; toolRefs: PublicAssistantToolRefInput[] }> {
    const pinnedIds = [...new Set(bindings.flatMap((binding) => binding.toolVersionId ? [binding.toolVersionId] : []))];
    const versions = pinnedIds.length
      ? await tx.select({ id: toolVersions.id, toolId: toolVersions.toolId, label: toolVersions.label })
        .from(toolVersions)
        .where(and(eq(toolVersions.orgId, orgId), inArray(toolVersions.id, pinnedIds)))
      : [];
    const byId = new Map<string, any>(versions.map((version: any) => [version.id, version]));

    return {
      toolIds: bindings.map((binding) => binding.toolId),
      toolRefs: bindings.map((binding) => {
        if (binding.versionMode === "latest") return { toolId: binding.toolId };
        const version = binding.toolVersionId ? byId.get(binding.toolVersionId) : undefined;
        if (!version || version.toolId !== binding.toolId) {
          throw new ApiError(500, "ASSISTANT_DRAFT_TOOL_BINDING_BROKEN", "Assistant draft references an unavailable pinned Tool version.", {
            toolId: binding.toolId,
            toolVersionId: binding.toolVersionId,
          });
        }
        return { toolId: binding.toolId, version: version.label };
      }),
    };
  }
}
