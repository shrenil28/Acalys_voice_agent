import { Injectable } from "@nestjs/common";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { assistantOrderKey, assistantRelocationKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import {
  assistantDraftFiles,
  assistantDraftInlineTools,
  assistantDraftRuntimeServerHeaders,
  assistantDraftSecrets,
  assistantDraftStructuredOutputBindings,
  assistantRuntimeServerHeaders,
  assistantDraftToolBindings,
  assistantDrafts,
  assistantFiles,
  assistantFolders,
  assistantInlineTools,
  assistantStructuredOutputBindings,
  assistantToolBindings,
  assistantSecrets,
  assistants,
  auditEvents,
  idempotencyKeys,
  type AdvancedConfigStored,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { canonicalJson } from "../../common/security/canonical-json.js";
import { newId } from "../../common/security/ids.js";
import { requestHash, validateIdempotencyKey, type IdempotencyInput } from "../idempotency/idempotency.js";
import {
  DEFAULT_ADVANCED,
  DEFAULT_ANALYSIS,
  DEFAULT_MODEL,
  DEFAULT_TOOL,
  DEFAULT_TRANSCRIBER,
  DEFAULT_VOICE,
} from "./assistant.defaults.js";
import {
  AdvancedConfigSchema,
  AnalysisConfigSchema,
  ModelConfigSchema,
  TranscriberConfigSchema,
  VoiceConfigSchema,
  mergeVoicePatch,
  type AssistantListQuery,
  type CreateAssistantInput,
  type PatchAssistantInput,
} from "./assistant.schemas.js";
import type { AssistantEntity, AssistantTool, AssistantWithRevision } from "./assistant.types.js";
import { AssistantToolBindingService } from "./assistant-tool-binding.service.js";
import { StructuredOutputBindingService } from "../structured-outputs/structured-output-binding.service.js";
import {
  assertInlineArtifactPlanExecutable,
  type ArtifactPlanPatchInput,
} from "../structured-outputs/structured-output.schemas.js";
import type { PublicAssistantToolRefInput } from "./public-assistant.schemas.js";
import { assistantDraftSecretAad, assistantSecretAad } from "./assistant-secret-aad.js";
import {
  DEFAULT_RUNTIME_SERVER,
  RuntimeServerConfigSchema,
  mergeRuntimeServerPatch,
  presentRuntimeServer,
  runtimeServerToInput,
  toStoredRuntimeServerConfig,
} from "./runtime-server.schemas.js";
import { organizationCredentials } from "../../common/db/schema.js";
import { hasCapability } from "../credentials/credential-policy.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import type { AssistantScopedEventType } from "../../common/events/event-catalog.js";
import {
  assertProviderCompliance,
  providerComplianceIssues,
  providerSelectionsWrittenBy,
} from "../model-catalog/provider-compliance.js";
import { readComplianceModeTx } from "../structured-outputs/compliance-policy.service.js";

/**
 * Non-secret endpoint descriptor for audit metadata.
 *
 * Kept local rather than imported from the webhooks module: the Assistant domain should not
 * depend on the webhook delivery module just to describe a URL, and that cross-module import
 * introduced a load-order cycle under the dev ESM loader.
 */
function webhookUrlDescriptor(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "invalid-webhook-url";
  }
}

const CursorSchema = z.object({
  position: z.number().int().min(0),
  createdAt: z.string().datetime(),
  id: z.string().min(1),
});

type Cursor = z.infer<typeof CursorSchema>;

type WriteContext = {
  principal: Principal;
  requestId?: string;
};

type AssistantRow = typeof assistants.$inferSelect;
type AssistantDraftRow = typeof assistantDrafts.$inferSelect;

class IdempotencyRaceError extends Error {}

function encodeCursor(value: Cursor): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCursor(value: string | undefined): Cursor | undefined {
  if (!value) return undefined;
  try {
    return CursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    throw new (class extends Error {})();
  }
}

function folderCondition(orgId: string, folderId: string | null): SQL<unknown> {
  return folderId === null
    ? and(eq(assistants.orgId, orgId), isNull(assistants.folderId), isNull(assistants.deletedAt))!
    : and(eq(assistants.orgId, orgId), eq(assistants.folderId, folderId), isNull(assistants.deletedAt))!;
}

function actor(context: WriteContext): { actorType: string; actorId: string } {
  return {
    actorType: context.principal.authType === "session" ? "user" : "api_key",
    actorId: context.principal.actorId,
  };
}

function sanitizeAdvanced(stored: AdvancedConfigStored): AssistantEntity["advanced"] {
  return { ...stored, serverUrlSecret: "" };
}

function toTool(row: typeof assistantInlineTools.$inferSelect): AssistantTool {
  return {
    id: row.id,
    type: row.type as AssistantTool["type"],
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    ...(row.functionName ? { functionName: row.functionName } : {}),
    ...(row.destNumber ? { destNumber: row.destNumber } : {}),
    ...(row.parameters ? { parameters: row.parameters } : {}),
  };
}

@Injectable()
export class AssistantService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    private readonly assistantToolBindings: AssistantToolBindingService,
    private readonly structuredOutputBindings: StructuredOutputBindingService,
  ) {}

  async list(
    orgId: string,
    query: AssistantListQuery,
    allowedAssistantIds?: readonly string[],
    principal?: Principal,
  ): Promise<{ items: AssistantEntity[]; nextCursor?: string; totalCount: number }> {
    let cursor: Cursor | undefined;
    if (query.cursor) {
      try {
        cursor = decodeCursor(query.cursor);
      } catch {
        throw Errors.validation({ cursor: "Invalid cursor." });
      }
    }

    const baseConditions: SQL<unknown>[] = [eq(assistants.orgId, orgId), isNull(assistants.deletedAt)];
    if (allowedAssistantIds?.length) baseConditions.push(inArray(assistants.id, [...allowedAssistantIds]));
    if (query.search) {
      const pattern = `%${query.search.replace(/[\\%_]/g, "\\$&")}%`;
      if (principal?.userId) {
        baseConditions.push(sql<boolean>`(
          ${assistants.name} ILIKE ${pattern}
          OR EXISTS (
            SELECT 1 FROM assistant_drafts ad
            WHERE ad.org_id = ${orgId}
              AND ad.assistant_id = ${assistants.id}
              AND ad.user_id = ${principal.userId}
              AND ad.name ILIKE ${pattern}
          )
        )`);
      } else {
        baseConditions.push(ilike(assistants.name, pattern));
      }
    }
    if (query.folderId === "root") baseConditions.push(isNull(assistants.folderId));
    else if (query.folderId) baseConditions.push(eq(assistants.folderId, query.folderId));
    const conditions = [...baseConditions];
    if (cursor) {
      conditions.push(or(
        gt(assistants.position, cursor.position),
        and(eq(assistants.position, cursor.position), lt(assistants.createdAt, new Date(cursor.createdAt))),
        and(
          eq(assistants.position, cursor.position),
          eq(assistants.createdAt, new Date(cursor.createdAt)),
          lt(assistants.id, cursor.id),
        ),
      )!);
    }

    const [rows, countRows] = await Promise.all([
      this.database.db
        .select()
        .from(assistants)
        .where(and(...conditions))
        .orderBy(asc(assistants.position), desc(assistants.createdAt), desc(assistants.id))
        .limit(query.limit + 1),
      this.database.db
        .select({ totalCount: sql<number>`count(*)::int` })
        .from(assistants)
        .where(and(...baseConditions)),
    ]);
    const totalCount = countRows[0]?.totalCount ?? 0;

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const items = await this.hydrate(page, principal);
    const last = page.at(-1);
    return {
      items,
      totalCount,
      ...(hasMore && last
        ? { nextCursor: encodeCursor({ position: last.position, createdAt: last.createdAt.toISOString(), id: last.id }) }
        : {}),
    };
  }

  async get(orgId: string, id: string, principal?: Principal): Promise<AssistantWithRevision> {
    const [row] = await this.database.db
      .select()
      .from(assistants)
      .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
      .limit(1);
    if (!row) throw Errors.notFound("assistant");
    const [entity] = await this.hydrate([row], principal);
    if (!entity) throw Errors.notFound("assistant");
    if (principal?.userId) {
      const [draft] = await this.database.db.select({ revision: assistantDrafts.revision }).from(assistantDrafts)
        .where(and(eq(assistantDrafts.orgId, orgId), eq(assistantDrafts.assistantId, id), eq(assistantDrafts.userId, principal.userId)))
        .limit(1);
      if (draft) return { entity, revision: draft.revision };
    }
    return { entity, revision: row.revision };
  }

  async create(
    orgId: string,
    input: CreateAssistantInput,
    context: WriteContext,
    idempotency?: IdempotencyInput,
    reusableTools?: readonly PublicAssistantToolRefInput[],
    /**
     * Recorded on the creation's audit row only, in the same transaction -- never on the platform
     * event, whose payload is a registered, customer-visible shape. An import records its report
     * here, as paths and counts.
     */
    auditMetadata: Record<string, unknown> = {},
  ): Promise<AssistantWithRevision> {
    const idem = idempotency ? this.prepareIdempotency(idempotency) : undefined;
    if (idem) {
      const replay = await this.findIdempotentAssistant(orgId, idem.key, idem.route, idem.hash);
      if (replay) return replay;
    }

    const id = newId("assistant");
    const transcriber = TranscriberConfigSchema.parse({ ...DEFAULT_TRANSCRIBER, ...input.transcriber });
    const model = ModelConfigSchema.parse({ ...DEFAULT_MODEL, ...input.model });
    const voice = VoiceConfigSchema.parse(mergeVoicePatch(DEFAULT_VOICE, input.voice));
    const analysis = AnalysisConfigSchema.parse({ ...DEFAULT_ANALYSIS, ...input.analysis });
    const advancedParsed = AdvancedConfigSchema.parse({
      ...DEFAULT_ADVANCED,
      serverUrlSecret: "",
      ...input.advanced,
    });
    const { serverUrlSecret, ...advanced } = advancedParsed;

    try {
      await this.database.db.transaction(async (tx) => {
        const now = await databaseAuthorityNow(tx);
        if (idem) {
          await tx.delete(idempotencyKeys).where(and(
            eq(idempotencyKeys.orgId, orgId),
            eq(idempotencyKeys.route, idem.route),
            eq(idempotencyKeys.key, idem.key),
            sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`,
          ));
          const reserved = await tx.insert(idempotencyKeys).values({
            id: newId("idempotency"),
            orgId,
            key: idem.key,
            route: idem.route,
            requestHash: idem.hash,
            resourceType: "assistant",
            resourceId: id,
            expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
          }).onConflictDoNothing().returning({ id: idempotencyKeys.id });
          if (!reserved.length) throw new IdempotencyRaceError();
        }

        await lockTextKeys(tx, [assistantOrderKey(orgId, input.folderId ?? null)]);
        if (input.folderId) await this.assertFolder(tx, orgId, input.folderId);

        // A new Assistant selects all three providers, defaults included, so all three are
        // judged. The defaults are HIPAA-eligible, so a plain create is never refused.
        const createMode = await readComplianceModeTx(tx, orgId);
        assertProviderCompliance(createMode, providerComplianceIssues(createMode, { transcriber, model, voice }));

      const [{ count: existingCount = 0 } = { count: 0 }] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(assistants)
        .where(and(eq(assistants.orgId, orgId), isNull(assistants.deletedAt)));
      const name = input.name ?? `New Assistant ${existingCount + 1}`;

      await tx.update(assistants)
        .set({ position: sql`${assistants.position} + 1` })
        .where(folderCondition(orgId, input.folderId ?? null));

      // Validated against the COMPLETE merged configuration, so a partial create payload is
      // held to exactly the same cross-field rules a later PATCH would be.
      const createRuntimeServerInput = RuntimeServerConfigSchema.parse(mergeRuntimeServerPatch(
        runtimeServerToInput(DEFAULT_RUNTIME_SERVER, null),
        input.runtimeServer ?? {},
      ));
      await this.assertRuntimeServerCredentialUsable(tx, orgId, createRuntimeServerInput.credentialId);
      const createRuntimeServer = toStoredRuntimeServerConfig(createRuntimeServerInput);
      const createRuntimeServerCredentialId = createRuntimeServerInput.credentialId;

      await tx.insert(assistants).values({
        id,
        orgId,
        folderId: input.folderId ?? null,
        name,
        version: input.version ?? "v1",
        revision: 1,
        position: 0,
        transcriber,
        model,
        voice,
        analysis,
        advanced,
        // A new Assistant starts with no Runtime Server destination. The default message
        // subscription is what the dashboard offers once a destination is first set, not
        // something a new Assistant silently carries.
        runtimeServer: createRuntimeServer,
        runtimeServerCredentialId: createRuntimeServerCredentialId,
        // Accepted at creation as well, so the schema never advertises a field the create
        // path would silently drop.
        ...(input.platformWebhookUrl !== undefined ? { platformWebhookUrl: input.platformWebhookUrl } : {}),
        createdAt: now,
        updatedAt: now,
      });

      const tools = input.tools ?? [{ ...DEFAULT_TOOL }];
      if (tools.length > 0) {
        await tx.insert(assistantInlineTools).values(tools.map((tool, index) => ({
          id: newId("tool"),
          orgId,
          assistantId: id,
          type: tool.type,
          name: tool.name,
          description: tool.description,
          enabled: tool.enabled,
          functionName: tool.functionName ?? null,
          destNumber: tool.destNumber ?? null,
          parameters: tool.parameters ?? null,
          position: index,
          createdAt: now,
          updatedAt: now,
        })));
      }

      if (input.files?.length) {
        await tx.insert(assistantFiles).values(input.files.map((file, index) => ({
          assistantId: id,
          fileId: file.id,
          orgId,
          nameSnapshot: file.name,
          sizeSnapshot: file.size,
          position: index,
          createdAt: now,
          updatedAt: now,
        })));
      }

      if (serverUrlSecret) {
        const encrypted = this.encryption.encrypt(serverUrlSecret, assistantSecretAad(orgId, id));
        await tx.insert(assistantSecrets).values({
          assistantId: id,
          orgId,
          serverUrlSecretCiphertext: encrypted.ciphertext,
          serverUrlSecretIv: encrypted.iv,
          serverUrlSecretTag: encrypted.tag,
          keyVersion: encrypted.keyVersion,
          createdAt: now,
          updatedAt: now,
        });
      }

        if (reusableTools !== undefined) {
          await this.assistantToolBindings.replaceSharedFromPublicTx(tx, orgId, id, reusableTools, now);
        }

        if (input.artifactPlan) {
          await this.applySharedArtifactPlanTx(tx, orgId, id, input.artifactPlan, now);
        }

        await this.appendEvents(tx, context, orgId, "assistant.created", id, {
          name,
          folderId: input.folderId ?? null,
          ...(reusableTools !== undefined ? { reusableToolCount: reusableTools.length } : {}),
        }, auditMetadata);
      });
    } catch (error) {
      if (error instanceof IdempotencyRaceError && idem) {
        const replay = await this.findIdempotentAssistant(orgId, idem.key, idem.route, idem.hash);
        if (replay) return replay;
        throw Errors.conflict("IDEMPOTENCY_IN_PROGRESS", "A request with this Idempotency-Key is already in progress.");
      }
      throw error;
    }

    return this.get(orgId, id, context.principal);
  }

  async patch(
    orgId: string,
    id: string,
    input: PatchAssistantInput,
    context: WriteContext,
    expectedRevision?: number,
    reusableTools?: readonly PublicAssistantToolRefInput[],
  ): Promise<AssistantWithRevision> {
    if (context.principal.userId) {
      if (reusableTools !== undefined) {
        throw Errors.forbidden("Dashboard reusable Tool selections must be edited through the Assistant Tool binding draft endpoint.");
      }
      // The platform webhook destination is operational routing configuration, not draft
      // content: it must take effect immediately, exactly like the organization's own
      // destination. Publishing a version must never be what switches where events go, and
      // an unpublished draft must never silently hold a live routing change. It is still
      // applied under the Assistant's revision guard, so concurrent edits conflict normally.
      const { platformWebhookUrl, ...draftInput } = input;
      if (platformWebhookUrl !== undefined) {
        await this.applyPlatformWebhookUrl(orgId, id, platformWebhookUrl, context, expectedRevision);
      }
      if (Object.keys(draftInput).length > 0) {
        await this.patchUserDraft(orgId, id, draftInput, context, expectedRevision);
      }
      return this.get(orgId, id, context.principal);
    }

    await this.database.db.transaction(async (tx) => {
      if (input.folderId !== undefined) {
        await lockTextKeys(tx, [assistantRelocationKey(orgId)]);
      }
      const [snapshot] = input.folderId !== undefined
        ? await tx.select({ folderId: assistants.folderId }).from(assistants)
            .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
            .limit(1)
        : [];
      if (input.folderId !== undefined) {
        if (!snapshot) throw Errors.notFound("assistant");
        await lockTextKeys(tx, [
          assistantOrderKey(orgId, snapshot.folderId),
          assistantOrderKey(orgId, input.folderId ?? null),
        ]);
      }
      const [current] = await tx
        .select()
        .from(assistants)
        .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1)
        .for("update");
      if (!current) throw Errors.notFound("assistant");
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: current.revision });
      }

      const now = new Date();
      const publicBindingUpdate = reusableTools !== undefined
        ? await this.assistantToolBindings.replaceSharedFromPublicTx(tx, orgId, id, reusableTools, now)
        : undefined;
      const nextTranscriber = input.transcriber
        ? TranscriberConfigSchema.parse({ ...current.transcriber, ...input.transcriber })
        : current.transcriber;
      const nextModel = input.model
        ? ModelConfigSchema.parse({ ...current.model, ...input.model })
        : current.model;
      const nextVoice = input.voice
        ? VoiceConfigSchema.parse(mergeVoicePatch(current.voice, input.voice))
        : current.voice;
      // HIPAA provider enforcement on what this write selects, never on what it merely carries.
      const patchMode = await readComplianceModeTx(tx, orgId);
      assertProviderCompliance(patchMode, providerComplianceIssues(
        patchMode,
        providerSelectionsWrittenBy(input, { transcriber: nextTranscriber, model: nextModel, voice: nextVoice }),
      ));
      const nextAnalysis = input.analysis
        ? AnalysisConfigSchema.parse({ ...current.analysis, ...input.analysis })
        : current.analysis;

      let nextAdvanced = current.advanced;
      let incomingSecret: string | undefined;
      if (input.advanced) {
        const parsed = AdvancedConfigSchema.parse({
          ...current.advanced,
          serverUrlSecret: "",
          ...input.advanced,
        });
        incomingSecret = parsed.serverUrlSecret || undefined;
        const { serverUrlSecret: _redacted, ...stored } = parsed;
        nextAdvanced = stored;
      }

      if (input.folderId !== undefined && input.folderId !== current.folderId) {
        if (input.folderId) await this.assertFolder(tx, orgId, input.folderId);
        await this.moveWithinTransaction(tx, orgId, id, input.folderId ?? null, null);
      }

      const updateWhere = expectedRevision === undefined
        ? and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt))
        : and(
            eq(assistants.id, id),
            eq(assistants.orgId, orgId),
            eq(assistants.revision, expectedRevision),
            isNull(assistants.deletedAt),
          );

      const updated = await tx.update(assistants)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.version !== undefined ? { version: input.version } : {}),
          ...(input.folderId !== undefined ? { folderId: input.folderId ?? null } : {}),
          // Current routing configuration, updated through the same revision compare-and-swap
          // as the rest of the Assistant, so a concurrent edit still conflicts correctly.
          ...(input.platformWebhookUrl !== undefined ? { platformWebhookUrl: input.platformWebhookUrl } : {}),
          transcriber: nextTranscriber,
          model: nextModel,
          voice: nextVoice,
          analysis: nextAnalysis,
          advanced: nextAdvanced,
          revision: current.revision + 1,
          updatedAt: now,
        })
        .where(updateWhere)
        .returning({ revision: assistants.revision });
      if (updated.length !== 1) {
        const [fresh] = await tx.select({ revision: assistants.revision }).from(assistants)
          .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
          .limit(1);
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: fresh?.revision });
      }

      if (input.tools) {
        const existing = await tx.select({ id: assistantInlineTools.id }).from(assistantInlineTools)
          .where(and(eq(assistantInlineTools.orgId, orgId), eq(assistantInlineTools.assistantId, id)));
        const existingIds = new Set(existing.map((row) => row.id));
        await tx.delete(assistantInlineTools)
          .where(and(eq(assistantInlineTools.orgId, orgId), eq(assistantInlineTools.assistantId, id)));
        if (input.tools.length) {
          await tx.insert(assistantInlineTools).values(input.tools.map((tool, index) => ({
            id: tool.id && existingIds.has(tool.id) ? tool.id : newId("tool"),
            orgId,
            assistantId: id,
            type: tool.type,
            name: tool.name,
            description: tool.description,
            enabled: tool.enabled,
            functionName: tool.functionName ?? null,
            destNumber: tool.destNumber ?? null,
            parameters: tool.parameters ?? null,
            position: index,
            createdAt: now,
            updatedAt: now,
          })));
        }
      }

      if (input.files) {
        await tx.delete(assistantFiles)
          .where(and(eq(assistantFiles.orgId, orgId), eq(assistantFiles.assistantId, id)));
        if (input.files.length) {
          await tx.insert(assistantFiles).values(input.files.map((file, index) => ({
            assistantId: id,
            fileId: file.id,
            orgId,
            nameSnapshot: file.name,
            sizeSnapshot: file.size,
            position: index,
            createdAt: now,
            updatedAt: now,
          })));
        }
      }

      if (incomingSecret) {
        const encrypted = this.encryption.encrypt(incomingSecret, assistantSecretAad(orgId, id));
        await tx.insert(assistantSecrets).values({
          assistantId: id,
          orgId,
          serverUrlSecretCiphertext: encrypted.ciphertext,
          serverUrlSecretIv: encrypted.iv,
          serverUrlSecretTag: encrypted.tag,
          keyVersion: encrypted.keyVersion,
          createdAt: now,
          updatedAt: now,
        }).onConflictDoUpdate({
          target: assistantSecrets.assistantId,
          set: {
            serverUrlSecretCiphertext: encrypted.ciphertext,
            serverUrlSecretIv: encrypted.iv,
            serverUrlSecretTag: encrypted.tag,
            keyVersion: encrypted.keyVersion,
            updatedAt: now,
          },
        });
      }

      if (input.artifactPlan) {
        await this.applySharedArtifactPlanTx(tx, orgId, id, input.artifactPlan, now);
      }

      await this.appendEvents(tx, context, orgId, "assistant.updated", id, {
        changedFields: [
          ...Object.keys(input),
          ...(publicBindingUpdate?.changed ? ["model.toolRefs"] : []),
        ],
        revision: current.revision + 1,
      });
    });

    return this.get(orgId, id);
  }


  /**
   * Apply the Assistant-level platform webhook destination to the live Assistant row.
   *
   * Deliberately not drafted or versioned: this decides where platform events are delivered
   * right now. It still honours If-Match/revision so a concurrent editor cannot silently
   * lose the change, and it bumps the revision like any other Assistant mutation.
   */
  private async applyPlatformWebhookUrl(
    orgId: string,
    id: string,
    platformWebhookUrl: string,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const [current] = await tx.select().from(assistants)
        .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1).for("update");
      // A foreign or missing Assistant reads as not-found so the response cannot confirm
      // that another organization's Assistant exists.
      if (!current) throw Errors.notFound("assistant");
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: current.revision });
      }
      if (current.platformWebhookUrl === platformWebhookUrl) return;

      const now = new Date();
      const updated = await tx.update(assistants)
        .set({ platformWebhookUrl, revision: current.revision + 1, updatedAt: now })
        .where(and(
          eq(assistants.id, id),
          eq(assistants.orgId, orgId),
          eq(assistants.revision, current.revision),
          isNull(assistants.deletedAt),
        ))
        .returning({ revision: assistants.revision });
      if (updated.length !== 1) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: current.revision });
      }

      // Auditable configuration change. Only a non-secret descriptor of the destination is
      // recorded, matching how the organization destination is audited.
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: context.principal.authType === "apiKey" ? "api_key" : "user",
        actorId: context.principal.userId ?? context.principal.apiKeyId ?? context.principal.actorId,
        action: "assistant.platform_webhook.updated",
        resourceType: "assistant",
        resourceId: id,
        requestId: context.requestId,
        metadata: {
          configured: platformWebhookUrl.length > 0,
          endpoint: platformWebhookUrl ? webhookUrlDescriptor(platformWebhookUrl) : null,
          previousEndpoint: current.platformWebhookUrl ? webhookUrlDescriptor(current.platformWebhookUrl) : null,
        },
      });
    });
  }

  private async patchUserDraft(
    orgId: string,
    id: string,
    input: PatchAssistantInput,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<void> {
    const userId = context.principal.userId;
    if (!userId) throw Errors.unauthorized();
    if (input.version !== undefined) {
      throw Errors.validation({ version: "Assistant version labels are server-owned. Publish or restore to change the current version." });
    }

    await this.database.db.transaction(async (tx) => {
      if (input.folderId !== undefined) await lockTextKeys(tx, [assistantRelocationKey(orgId)]);
      const [location] = input.folderId !== undefined
        ? await tx.select({ folderId: assistants.folderId }).from(assistants)
          .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt))).limit(1)
        : [];
      if (input.folderId !== undefined) {
        if (!location) throw Errors.notFound("assistant");
        await lockTextKeys(tx, [assistantOrderKey(orgId, location.folderId), assistantOrderKey(orgId, input.folderId ?? null)]);
      }

      const parentQuery = tx.select().from(assistants)
        .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1);
      const [parent] = input.folderId !== undefined ? await parentQuery.for("update") : await parentQuery.for("share");
      if (!parent) throw Errors.notFound("assistant");

      const [draft] = await tx.select().from(assistantDrafts)
        .where(and(eq(assistantDrafts.orgId, orgId), eq(assistantDrafts.assistantId, id), eq(assistantDrafts.userId, userId)))
        .limit(1).for("update");
      const currentRevision = draft?.revision ?? parent.revision;
      if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision });
      }

      const [currentTools, currentFiles] = draft
        ? await Promise.all([
          tx.select().from(assistantDraftInlineTools)
            .where(and(eq(assistantDraftInlineTools.orgId, orgId), eq(assistantDraftInlineTools.draftId, draft.id)))
            .orderBy(asc(assistantDraftInlineTools.position), asc(assistantDraftInlineTools.id)),
          tx.select().from(assistantDraftFiles)
            .where(and(eq(assistantDraftFiles.orgId, orgId), eq(assistantDraftFiles.draftId, draft.id)))
            .orderBy(asc(assistantDraftFiles.position), asc(assistantDraftFiles.fileId)),
        ])
        : await Promise.all([
          tx.select().from(assistantInlineTools)
            .where(and(eq(assistantInlineTools.orgId, orgId), eq(assistantInlineTools.assistantId, id)))
            .orderBy(asc(assistantInlineTools.position), asc(assistantInlineTools.id)),
          tx.select().from(assistantFiles)
            .where(and(eq(assistantFiles.orgId, orgId), eq(assistantFiles.assistantId, id)))
            .orderBy(asc(assistantFiles.position), asc(assistantFiles.fileId)),
        ]);

      const currentName = draft?.name ?? parent.name;
      const currentTranscriber = draft?.transcriber ?? parent.transcriber;
      const currentModel = draft?.model ?? parent.model;
      const currentVoice = draft?.voice ?? parent.voice;
      const currentAnalysis = draft?.analysis ?? parent.analysis;
      const currentAdvanced = draft?.advanced ?? parent.advanced;
      const currentRuntimeServer = draft?.runtimeServer ?? parent.runtimeServer;
      const currentRuntimeServerCredentialId = draft
        ? draft.runtimeServerCredentialId
        : parent.runtimeServerCredentialId;
      const currentSecretMode = draft?.serverUrlSecretMode ?? "inherit";

      const nextTranscriber = input.transcriber
        ? TranscriberConfigSchema.parse({ ...currentTranscriber, ...input.transcriber })
        : currentTranscriber;
      const nextModel = input.model
        ? ModelConfigSchema.parse({ ...currentModel, ...input.model })
        : currentModel;
      const nextVoice = input.voice
        ? VoiceConfigSchema.parse(mergeVoicePatch(currentVoice, input.voice))
        : currentVoice;
      // The dashboard's per-user draft path: judged exactly as a shared write is.
      const draftMode = await readComplianceModeTx(tx, orgId);
      assertProviderCompliance(draftMode, providerComplianceIssues(
        draftMode,
        providerSelectionsWrittenBy(input, { transcriber: nextTranscriber, model: nextModel, voice: nextVoice }),
      ));
      const nextAnalysis = input.analysis
        ? AnalysisConfigSchema.parse({ ...currentAnalysis, ...input.analysis })
        : currentAnalysis;

      let nextAdvanced = currentAdvanced;
      let incomingSecret: string | undefined;
      if (input.advanced) {
        const parsed = AdvancedConfigSchema.parse({ ...currentAdvanced, serverUrlSecret: "", ...input.advanced });
        incomingSecret = parsed.serverUrlSecret || undefined;
        const { serverUrlSecret: _redacted, ...stored } = parsed;
        nextAdvanced = stored;
      }
      const nextSecretMode: AssistantDraftRow["serverUrlSecretMode"] = incomingSecret ? "replace" : currentSecretMode;

      // Runtime Server configuration is versioned Assistant behaviour, so it is patched into
      // the DRAFT here like every other configuration section -- never applied straight to
      // the published Assistant. Header values are secret and are carried separately from
      // the stored document, exactly as serverUrlSecret is.
      let nextRuntimeServer = currentRuntimeServer;
      let nextRuntimeServerCredentialId = currentRuntimeServerCredentialId;
      let incomingHeaderValues: { name: string; value: string }[] | undefined;
      if (input.runtimeServer) {
        const parsed = RuntimeServerConfigSchema.parse(mergeRuntimeServerPatch(
          runtimeServerToInput(currentRuntimeServer, currentRuntimeServerCredentialId),
          input.runtimeServer,
        ));
        await this.assertRuntimeServerCredentialUsable(tx, orgId, parsed.credentialId);
        incomingHeaderValues = parsed.headers.map((header) => ({ name: header.name, value: header.value }));
        nextRuntimeServer = toStoredRuntimeServerConfig(parsed);
        nextRuntimeServerCredentialId = parsed.credentialId;
      }

      const existingToolIds = new Set(currentTools.map((tool: any) => tool.id));
      const nextTools = input.tools
        ? input.tools.map((tool) => ({
          id: tool.id && existingToolIds.has(tool.id) ? tool.id : newId("assistantDraftTool"),
          type: tool.type,
          name: tool.name,
          description: tool.description,
          enabled: tool.enabled,
          functionName: tool.functionName ?? null,
          destNumber: tool.destNumber ?? null,
          parameters: tool.parameters ?? null,
        }))
        : currentTools.map((tool: any) => ({
          id: tool.id, type: tool.type, name: tool.name, description: tool.description, enabled: tool.enabled,
          functionName: tool.functionName ?? null, destNumber: tool.destNumber ?? null, parameters: tool.parameters ?? null,
        }));
      const nextFiles = input.files
        ? input.files.map((file) => ({ id: file.id, name: file.name, size: file.size }))
        : currentFiles.map((file: any) => ({ id: file.fileId, name: file.nameSnapshot, size: file.sizeSnapshot }));

      /**
       * The structured-output plan has to take part in the change comparison.
       *
       * The early return below is what stops an unchanged save burning a revision, and it is
       * decided from these bytes alone. A plan edit that was invisible here took that return:
       * HTTP 200, no draft written, the attachment silently discarded -- the same failure the
       * Runtime Server header values hit, for the same reason.
       */
      const currentPlan = await this.effectiveDraftPlanTx(tx, orgId, id, draft, parent);
      const nextPlan = {
        structuredOutputIds: input.artifactPlan?.structuredOutputIds ?? currentPlan.structuredOutputIds,
        structuredOutputs: (input.artifactPlan?.structuredOutputs ?? currentPlan.structuredOutputs) as Record<string, unknown>[],
      };

      const currentComparable = {
        artifactPlan: currentPlan,
        name: currentName, transcriber: currentTranscriber, model: currentModel, voice: currentVoice,
        analysis: currentAnalysis, advanced: currentAdvanced, secretMode: currentSecretMode,
        runtimeServer: currentRuntimeServer, runtimeServerCredentialId: currentRuntimeServerCredentialId,
        tools: currentTools.map((tool: any) => ({
          id: tool.id, type: tool.type, name: tool.name, description: tool.description, enabled: tool.enabled,
          functionName: tool.functionName ?? null, destNumber: tool.destNumber ?? null, parameters: tool.parameters ?? null,
        })),
        files: currentFiles.map((file: any) => ({ id: file.fileId, name: file.nameSnapshot, size: file.sizeSnapshot })),
      };
      const nextComparable = {
        artifactPlan: nextPlan,
        name: input.name ?? currentName, transcriber: nextTranscriber, model: nextModel, voice: nextVoice,
        analysis: nextAnalysis, advanced: nextAdvanced, secretMode: nextSecretMode,
        runtimeServer: nextRuntimeServer, runtimeServerCredentialId: nextRuntimeServerCredentialId,
        tools: nextTools, files: nextFiles,
      };
      // Header VALUES are deliberately absent from `runtimeServer` -- it stores `headerNames`
      // only -- so they are invisible to the comparable bytes below. Without this term, rotating
      // a header value while keeping its name took the unchanged early return and was silently
      // discarded: HTTP 200, no draft, the new value never written. Treated exactly like
      // `incomingSecret`: an explicitly submitted value is a change even when it happens to
      // equal the stored one, which also keeps this from becoming an equality oracle over
      // write-only secret material. A submitted empty value means "keep the stored value"
      // (see resolveRuntimeServerHeaderValues), so an unrelated save still round-trips as
      // unchanged rather than burning a revision.
      const incomingHeaderValueWrite = incomingHeaderValues?.some((header) => header.value !== "") ?? false;
      const configurationChanged = incomingSecret !== undefined
        || incomingHeaderValueWrite
        || canonicalJson(currentComparable) !== canonicalJson(nextComparable);
      const folderChanged = input.folderId !== undefined && (input.folderId ?? null) !== parent.folderId;
      if (!configurationChanged && !folderChanged) return;

      const now = new Date();
      let parentRevisionAfterMove = parent.revision;
      if (folderChanged) {
        if (input.folderId) await this.assertFolder(tx, orgId, input.folderId);
        await this.moveWithinTransaction(tx, orgId, id, input.folderId ?? null, null);
        parentRevisionAfterMove = parent.revision + 1;
        const moved = await tx.update(assistants).set({
          folderId: input.folderId ?? null,
          revision: parentRevisionAfterMove,
          updatedAt: now,
        }).where(and(
          eq(assistants.id, id),
          eq(assistants.orgId, orgId),
          eq(assistants.revision, parent.revision),
          isNull(assistants.deletedAt),
        )).returning({ revision: assistants.revision });
        if (moved.length !== 1) {
          throw Errors.preconditionFailed({ expectedRevision: currentRevision, currentRevision: parent.revision });
        }
        await this.appendEvents(tx, context, orgId, "assistant.moved", id, { folderId: input.folderId ?? null, beforeAssistantId: null });
      }

      if (!configurationChanged) {
        if (draft) {
          const bumped = await tx.update(assistantDrafts).set({ revision: draft.revision + 1, updatedAt: now })
            .where(and(eq(assistantDrafts.id, draft.id), eq(assistantDrafts.revision, draft.revision)))
            .returning({ revision: assistantDrafts.revision });
          if (bumped.length !== 1) {
            throw Errors.preconditionFailed({ expectedRevision: draft.revision });
          }
        }
        return;
      }

      const nextRevision = Math.max(currentRevision, parentRevisionAfterMove) + 1;
      const draftId = draft?.id ?? newId("assistantDraft");
      if (draft) {
        const updated = await tx.update(assistantDrafts).set({
          name: nextComparable.name,
          transcriber: nextTranscriber,
          model: nextModel,
          voice: nextVoice,
          analysis: nextAnalysis,
          advanced: nextAdvanced,
          runtimeServer: nextRuntimeServer,
          runtimeServerCredentialId: nextRuntimeServerCredentialId,
          serverUrlSecretMode: nextSecretMode,
          toolBindingsInitialized: true,
          revision: nextRevision,
          updatedAt: now,
        }).where(and(eq(assistantDrafts.id, draft.id), eq(assistantDrafts.revision, draft.revision)))
          .returning({ id: assistantDrafts.id });
        if (updated.length !== 1) throw Errors.preconditionFailed({ expectedRevision: draft.revision });
      } else {
        await tx.insert(assistantDrafts).values({
          id: draftId,
          orgId,
          assistantId: id,
          userId,
          actorKey: `user:${userId}`,
          basedOnVersionId: parent.publishedVersionId,
          revision: nextRevision,
          name: nextComparable.name,
          transcriber: nextTranscriber,
          model: nextModel,
          voice: nextVoice,
          analysis: nextAnalysis,
          advanced: nextAdvanced,
          runtimeServer: nextRuntimeServer,
          runtimeServerCredentialId: nextRuntimeServerCredentialId,
          serverUrlSecretMode: nextSecretMode,
          toolBindingsInitialized: true,
          createdAt: now,
          updatedAt: now,
        });
      }

      if (!draft || !draft.toolBindingsInitialized) {
        await this.snapshotSharedToolBindingsIntoDraft(tx, orgId, id, draftId, now);
      }

      /**
       * The structured-output plan lands in the DRAFT, and only reaches calls on publish.
       *
       * An uninitialised draft still inherits the shared selection, so a caller who edits an
       * unrelated field does not silently detach every structured output when they publish.
       */
      if (!draft || !draft.structuredOutputBindingsInitialized) {
        await this.structuredOutputBindings.snapshotSharedIntoDraftTx(tx, orgId, id, draftId, now);
      }
      if (input.artifactPlan) {
        if (input.artifactPlan.structuredOutputs !== undefined) {
          assertInlineArtifactPlanExecutable(input.artifactPlan.structuredOutputs);
          await tx.update(assistantDrafts)
            .set({ artifactPlanStructuredOutputs: nextPlan.structuredOutputs, updatedAt: now })
            .where(eq(assistantDrafts.id, draftId));
        }
        if (input.artifactPlan.structuredOutputIds !== undefined) {
          await this.structuredOutputBindings.assertOutputsExistTx(
            tx, orgId, nextPlan.structuredOutputIds, "artifactPlan.structuredOutputIds",
          );
          await this.structuredOutputBindings.replaceDraftSelectionTx(
            tx, orgId, id, draftId, nextPlan.structuredOutputIds, now,
          );
        }
      }

      await tx.delete(assistantDraftInlineTools).where(and(eq(assistantDraftInlineTools.orgId, orgId), eq(assistantDraftInlineTools.draftId, draftId)));
      if (nextTools.length) {
        await tx.insert(assistantDraftInlineTools).values(nextTools.map((tool, position) => ({
          id: tool.id,
          orgId,
          assistantId: id,
          draftId,
          type: tool.type,
          name: tool.name,
          description: tool.description,
          enabled: tool.enabled,
          functionName: tool.functionName,
          destNumber: tool.destNumber,
          parameters: tool.parameters,
          position,
          createdAt: now,
          updatedAt: now,
        })));
      }

      await tx.delete(assistantDraftFiles).where(and(eq(assistantDraftFiles.orgId, orgId), eq(assistantDraftFiles.draftId, draftId)));
      if (nextFiles.length) {
        await tx.insert(assistantDraftFiles).values(nextFiles.map((file, position) => ({
          orgId,
          assistantId: id,
          draftId,
          fileId: file.id,
          nameSnapshot: file.name,
          sizeSnapshot: file.size,
          position,
          createdAt: now,
          updatedAt: now,
        })));
      }

      if (incomingSecret) {
        const encrypted = this.encryption.encrypt(incomingSecret, assistantDraftSecretAad(orgId, id, draftId));
        await tx.insert(assistantDraftSecrets).values({
          draftId,
          orgId,
          assistantId: id,
          serverUrlSecretCiphertext: encrypted.ciphertext,
          serverUrlSecretIv: encrypted.iv,
          serverUrlSecretTag: encrypted.tag,
          keyVersion: encrypted.keyVersion,
          createdAt: now,
          updatedAt: now,
        }).onConflictDoUpdate({
          target: assistantDraftSecrets.draftId,
          set: {
            serverUrlSecretCiphertext: encrypted.ciphertext,
            serverUrlSecretIv: encrypted.iv,
            serverUrlSecretTag: encrypted.tag,
            keyVersion: encrypted.keyVersion,
            updatedAt: now,
          },
        });
      }

      // Header VALUES are secret material, encrypted under the draft's AAD and never written
      // into the configuration document. Resolved against what is already stored so a PATCH
      // that omits a value means "keep the stored value" rather than blanking it -- values
      // are write-only, so an unrelated save always round-trips them empty.
      if (incomingHeaderValues !== undefined) {
        const resolved = await this.resolveRuntimeServerHeaderValues(
          tx, orgId, id, draft?.id, incomingHeaderValues,
        );
        await tx.delete(assistantDraftRuntimeServerHeaders)
          .where(and(
            eq(assistantDraftRuntimeServerHeaders.orgId, orgId),
            eq(assistantDraftRuntimeServerHeaders.draftId, draftId),
          ));
        if (resolved.length) {
          await tx.insert(assistantDraftRuntimeServerHeaders).values(resolved.map((header, position) => {
            const encrypted = this.encryption.encrypt(
              header.value,
              assistantDraftSecretAad(orgId, id, draftId),
            );
            return {
              draftId,
              orgId,
              assistantId: id,
              name: header.name,
              valueCiphertext: encrypted.ciphertext,
              valueIv: encrypted.iv,
              valueTag: encrypted.tag,
              keyVersion: encrypted.keyVersion,
              position,
              createdAt: now,
              updatedAt: now,
            };
          }));
        }
      }

      // Runtime Server changes are separately auditable: they decide where live-call data
      // will be sent, which is a security-relevant configuration change even while it sits
      // in a draft. Only non-secret descriptors are recorded -- never the header values, the
      // signing secret, or a full URL that could carry a token in its path or query.
      if (input.runtimeServer) {
        await tx.insert(auditEvents).values({
          id: newId("audit"),
          orgId,
          actorType: context.principal.authType === "apiKey" ? "api_key" : "user",
          actorId: context.principal.userId ?? context.principal.apiKeyId ?? context.principal.actorId,
          action: "assistant.runtime_server.updated",
          resourceType: "assistant",
          resourceId: id,
          requestId: context.requestId,
          metadata: {
            draftId,
            configured: nextRuntimeServer.url.length > 0,
            endpoint: nextRuntimeServer.url ? webhookUrlDescriptor(nextRuntimeServer.url) : null,
            previousEndpoint: currentRuntimeServer.url ? webhookUrlDescriptor(currentRuntimeServer.url) : null,
            timeoutSeconds: nextRuntimeServer.timeoutSeconds,
            messageCount: nextRuntimeServer.messages.length,
            // Names only: a header VALUE is secret material and must never enter the audit
            // trail, which is read far more widely than the configuration itself.
            headerNames: nextRuntimeServer.headerNames,
            credentialAttached: nextRuntimeServerCredentialId !== null,
            credentialChanged: nextRuntimeServerCredentialId !== currentRuntimeServerCredentialId,
          },
        });
      }

      await this.appendEvents(tx, context, orgId, "assistant.draft.updated", id, {
        changedFields: Object.keys(input).filter((field) => field !== "folderId" && field !== "version"),
        draftId,
        draftRevision: nextRevision,
        basedOnVersionId: draft?.basedOnVersionId ?? parent.publishedVersionId,
      });
    });
  }

  async duplicate(
    orgId: string,
    id: string,
    context: WriteContext,
    idempotency?: IdempotencyInput,
  ): Promise<AssistantWithRevision> {
    if (idempotency) {
      const idem = this.prepareIdempotency(idempotency);
      const replay = await this.findIdempotentAssistant(orgId, idem.key, idem.route, idem.hash);
      if (replay) return replay;
    }
    const source = await this.get(orgId, id, context.principal);
    const plaintextSecret = await this.readEffectiveSecret(orgId, id, context.principal);

    return this.create(orgId, {
      name: `${source.entity.name} (Copy)`,
      version: "v1",
      folderId: source.entity.folderId ?? null,
      transcriber: source.entity.transcriber,
      model: source.entity.model,
      voice: source.entity.voice,
      tools: source.entity.tools,
      analysis: source.entity.analysis,
      advanced: { ...source.entity.advanced, serverUrlSecret: plaintextSecret },
      files: source.entity.files,
    }, context, idempotency);
  }

  async delete(orgId: string, id: string, context: WriteContext, expectedRevision?: number): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [assistantRelocationKey(orgId)]);
      const [snapshot] = await tx.select({ folderId: assistants.folderId }).from(assistants)
        .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1);
      if (!snapshot) throw Errors.notFound("assistant");
      await lockTextKeys(tx, [assistantOrderKey(orgId, snapshot.folderId)]);
      const [current] = await tx.select().from(assistants)
        .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1)
        .for("update");
      if (!current) throw Errors.notFound("assistant");
      let effectiveRevision = current.revision;
      if (context.principal.userId) {
        const [draft] = await tx.select({ revision: assistantDrafts.revision }).from(assistantDrafts)
          .where(and(eq(assistantDrafts.orgId, orgId), eq(assistantDrafts.assistantId, id), eq(assistantDrafts.userId, context.principal.userId)))
          .limit(1).for("update");
        if (draft) effectiveRevision = draft.revision;
      }
      if (expectedRevision !== undefined && effectiveRevision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: effectiveRevision });
      }
      const now = new Date();
      const deleted = await tx.update(assistants).set({
        deletedAt: now,
        deletedByUserId: context.principal.userId ?? null,
        revision: current.revision + 1,
        updatedAt: now,
      }).where(and(
        eq(assistants.id, id),
        eq(assistants.orgId, orgId),
        eq(assistants.revision, current.revision),
        isNull(assistants.deletedAt),
      )).returning({ revision: assistants.revision });
      if (deleted.length !== 1) {
        throw Errors.preconditionFailed({ expectedRevision: effectiveRevision, currentRevision: current.revision });
      }
      await this.compactPositions(tx, orgId, current.folderId);
      await this.appendEvents(tx, context, orgId, "assistant.deleted", id, { name: current.name });
    });
  }

  async clearServerUrlSecret(orgId: string, id: string, context: WriteContext, expectedRevision?: number): Promise<AssistantWithRevision> {
    if (context.principal.userId) {
      await this.clearUserDraftSecret(orgId, id, context, expectedRevision);
      return this.get(orgId, id, context.principal);
    }

    await this.database.db.transaction(async (tx) => {
      const [current] = await tx.select({ revision: assistants.revision }).from(assistants)
        .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1)
        .for("update");
      if (!current) throw Errors.notFound("assistant");
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: current.revision });
      }
      await tx.delete(assistantSecrets)
        .where(and(eq(assistantSecrets.orgId, orgId), eq(assistantSecrets.assistantId, id)));
      const updateWhere = expectedRevision === undefined
        ? and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt))
        : and(eq(assistants.id, id), eq(assistants.orgId, orgId), eq(assistants.revision, expectedRevision), isNull(assistants.deletedAt));
      const updated = await tx.update(assistants).set({ revision: current.revision + 1, updatedAt: new Date() })
        .where(updateWhere)
        .returning({ revision: assistants.revision });
      if (updated.length !== 1) throw Errors.preconditionFailed({ expectedRevision });
      await this.appendEvents(tx, context, orgId, "assistant.secret.cleared", id, { revision: current.revision + 1 });
    });
    return this.get(orgId, id);
  }

  private async clearUserDraftSecret(
    orgId: string,
    id: string,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<void> {
    const userId = context.principal.userId;
    if (!userId) throw Errors.unauthorized();
    await this.database.db.transaction(async (tx) => {
      const [parent] = await tx.select().from(assistants)
        .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1).for("share");
      if (!parent) throw Errors.notFound("assistant");
      const [draft] = await tx.select().from(assistantDrafts)
        .where(and(eq(assistantDrafts.orgId, orgId), eq(assistantDrafts.assistantId, id), eq(assistantDrafts.userId, userId)))
        .limit(1).for("update");
      const currentRevision = draft?.revision ?? parent.revision;
      if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision });
      }
      if (draft?.serverUrlSecretMode === "clear") return;

      const now = new Date();
      const nextRevision = currentRevision + 1;
      let draftId = draft?.id;
      if (draft) {
        const updated = await tx.update(assistantDrafts).set({
          serverUrlSecretMode: "clear",
          toolBindingsInitialized: true,
          revision: nextRevision,
          updatedAt: now,
        }).where(and(eq(assistantDrafts.id, draft.id), eq(assistantDrafts.revision, draft.revision)))
          .returning({ revision: assistantDrafts.revision });
        if (updated.length !== 1) {
          throw Errors.preconditionFailed({ expectedRevision: draft.revision });
        }
      } else {
        draftId = newId("assistantDraft");
        await tx.insert(assistantDrafts).values({
          id: draftId,
          orgId,
          assistantId: id,
          userId,
          actorKey: `user:${userId}`,
          basedOnVersionId: parent.publishedVersionId,
          revision: nextRevision,
          name: parent.name,
          transcriber: parent.transcriber,
          model: parent.model,
          voice: parent.voice,
          analysis: parent.analysis,
          advanced: parent.advanced,
          runtimeServer: parent.runtimeServer,
          runtimeServerCredentialId: parent.runtimeServerCredentialId,
          serverUrlSecretMode: "clear",
          toolBindingsInitialized: true,
          createdAt: now,
          updatedAt: now,
        });
        const [tools, files] = await Promise.all([
          tx.select().from(assistantInlineTools)
            .where(and(eq(assistantInlineTools.orgId, orgId), eq(assistantInlineTools.assistantId, id)))
            .orderBy(asc(assistantInlineTools.position), asc(assistantInlineTools.id)),
          tx.select().from(assistantFiles)
            .where(and(eq(assistantFiles.orgId, orgId), eq(assistantFiles.assistantId, id)))
            .orderBy(asc(assistantFiles.position), asc(assistantFiles.fileId)),
        ]);
        if (tools.length) {
          await tx.insert(assistantDraftInlineTools).values(tools.map((tool) => ({
            id: tool.id,
            orgId,
            assistantId: id,
            draftId: draftId!,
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
          await tx.insert(assistantDraftFiles).values(files.map((file) => ({
            orgId,
            assistantId: id,
            draftId: draftId!,
            fileId: file.fileId,
            nameSnapshot: file.nameSnapshot,
            sizeSnapshot: file.sizeSnapshot,
            position: file.position,
            createdAt: now,
            updatedAt: now,
          })));
        }
      }
      if (!draft || !draft.toolBindingsInitialized) {
        await this.snapshotSharedToolBindingsIntoDraft(tx, orgId, id, draftId!, now);
      }
      await tx.delete(assistantDraftSecrets).where(eq(assistantDraftSecrets.draftId, draftId!));
      await this.appendEvents(tx, context, orgId, "assistant.draft.secret.cleared", id, {
        draftId,
        draftRevision: nextRevision,
        basedOnVersionId: draft?.basedOnVersionId ?? parent.publishedVersionId,
      });
    });
  }

  /**
   * The caller's effective structured-output plan: their draft's, or the shared one.
   *
   * Same rule as every other section -- a draft that has not taken ownership of the selection
   * still inherits the shared one, so an unrelated edit cannot detach anything.
   */
  private async effectiveDraftPlanTx(
    tx: any,
    orgId: string,
    assistantId: string,
    draft: AssistantDraftRow | null | undefined,
    parent: AssistantRow,
  ): Promise<{ structuredOutputIds: string[]; structuredOutputs: Record<string, unknown>[] }> {
    const rows = draft?.structuredOutputBindingsInitialized
      ? await tx.select({ structuredOutputId: assistantDraftStructuredOutputBindings.structuredOutputId })
        .from(assistantDraftStructuredOutputBindings)
        .where(and(
          eq(assistantDraftStructuredOutputBindings.orgId, orgId),
          eq(assistantDraftStructuredOutputBindings.draftId, draft.id),
        ))
        .orderBy(asc(assistantDraftStructuredOutputBindings.position))
      : await tx.select({ structuredOutputId: assistantStructuredOutputBindings.structuredOutputId })
        .from(assistantStructuredOutputBindings)
        .where(and(
          eq(assistantStructuredOutputBindings.orgId, orgId),
          eq(assistantStructuredOutputBindings.assistantId, assistantId),
        ))
        .orderBy(asc(assistantStructuredOutputBindings.position));

    return {
      structuredOutputIds: rows.map((row: { structuredOutputId: string }) => row.structuredOutputId),
      structuredOutputs: ((draft?.artifactPlanStructuredOutputs ?? parent.artifactPlanStructuredOutputs) ?? []) as Record<string, unknown>[],
    };
  }

  /**
   * Apply an artifact plan to the SHARED live Assistant.
   *
   * The API-key path, and the create path, which has no draft to land in. Partial: a plan that
   * names only `structuredOutputIds` leaves inline definitions alone, and vice versa, so a
   * client updating one never silently clears the other.
   */
  private async applySharedArtifactPlanTx(
    tx: any,
    orgId: string,
    assistantId: string,
    plan: ArtifactPlanPatchInput,
    now: Date,
  ): Promise<void> {
    if (plan.structuredOutputs !== undefined) {
      assertInlineArtifactPlanExecutable(plan.structuredOutputs);
      await tx.update(assistants)
        .set({ artifactPlanStructuredOutputs: plan.structuredOutputs, updatedAt: now })
        .where(and(eq(assistants.orgId, orgId), eq(assistants.id, assistantId)));
    }
    if (plan.structuredOutputIds !== undefined) {
      await this.structuredOutputBindings.assertOutputsExistTx(
        tx, orgId, plan.structuredOutputIds, "artifactPlan.structuredOutputIds",
      );
      await this.structuredOutputBindings.replaceSharedSelectionTx(
        tx, orgId, assistantId, plan.structuredOutputIds, now,
      );
    }
  }

  private async snapshotSharedToolBindingsIntoDraft(
    tx: any,
    orgId: string,
    assistantId: string,
    draftId: string,
    now: Date,
  ): Promise<void> {
    const rows = await tx.select().from(assistantToolBindings)
      .where(and(eq(assistantToolBindings.orgId, orgId), eq(assistantToolBindings.assistantId, assistantId)))
      .orderBy(asc(assistantToolBindings.position), asc(assistantToolBindings.toolId));
    await tx.delete(assistantDraftToolBindings).where(and(
      eq(assistantDraftToolBindings.orgId, orgId),
      eq(assistantDraftToolBindings.draftId, draftId),
    ));
    if (!rows.length) return;
    await tx.insert(assistantDraftToolBindings).values(rows.map((row: any) => ({
      orgId,
      assistantId,
      draftId,
      toolId: row.toolId,
      versionMode: row.versionMode,
      toolVersionId: row.toolVersionId,
      position: row.position,
      createdAt: now,
      updatedAt: now,
    })));
  }

  async move(
    orgId: string,
    id: string,
    folderId: string | null,
    beforeAssistantId: string | null,
    context: WriteContext,
  ): Promise<AssistantWithRevision> {
    await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [assistantRelocationKey(orgId)]);
      const [snapshot] = await tx.select({ folderId: assistants.folderId }).from(assistants)
        .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1);
      if (!snapshot) throw Errors.notFound("assistant");
      await lockTextKeys(tx, [
        assistantOrderKey(orgId, snapshot.folderId),
        assistantOrderKey(orgId, folderId),
      ]);
      const [current] = await tx.select().from(assistants)
        .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1)
        .for("update");
      if (!current) throw Errors.notFound("assistant");
      if (folderId) await this.assertFolder(tx, orgId, folderId);
      if (beforeAssistantId === id) {
        throw Errors.validation({ beforeAssistantId: "An assistant cannot be positioned before itself." });
      }
      if (beforeAssistantId) {
        const [before] = await tx.select({ id: assistants.id, folderId: assistants.folderId }).from(assistants)
          .where(and(eq(assistants.id, beforeAssistantId), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
          .limit(1);
        if (!before || before.folderId !== folderId) {
          throw Errors.validation({ beforeAssistantId: "Target assistant must exist in the destination folder." });
        }
      }
      await this.moveWithinTransaction(tx, orgId, id, folderId, beforeAssistantId);
      await tx.update(assistants)
        .set({ folderId, revision: current.revision + 1, updatedAt: new Date() })
        .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId)));
      await this.appendEvents(tx, context, orgId, "assistant.moved", id, { folderId, beforeAssistantId });
    });
    return this.get(orgId, id, context.principal);
  }

  /**
   * Set the display order of every Assistant in one folder.
   *
   * Scoped to a folder because `position` is only meaningful within one: the index and the
   * advisory lock are both keyed on (organization, folder), and ordering ids from two folders
   * together would make position ambiguous.
   *
   * The caller sends the complete ordering and it is applied in one transaction. Reordering by
   * a sequence of single moves would be one request per Assistant and could stop halfway,
   * leaving a list in an order nobody asked for.
   *
   * The set must match the folder's active Assistants exactly. A partial list would leave the
   * omitted ones holding stale positions and colliding with the new ones, and accepting an id
   * from another organization or folder is how a reorder becomes a cross-tenant read.
   */
  async reorder(
    orgId: string,
    folderId: string | null,
    assistantIds: string[],
    context: WriteContext,
  ): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      // Same key the move path takes, so a reorder and a move into this folder serialize
      // rather than interleaving into overlapping positions.
      await lockTextKeys(tx, [assistantOrderKey(orgId, folderId)]);
      if (folderId) await this.assertFolder(tx, orgId, folderId);

      const current = await tx.select({ id: assistants.id }).from(assistants)
        .where(and(
          eq(assistants.orgId, orgId),
          folderId === null ? isNull(assistants.folderId) : eq(assistants.folderId, folderId),
          isNull(assistants.deletedAt),
        ))
        .orderBy(asc(assistants.position), asc(assistants.createdAt));
      const currentIds = current.map((row) => row.id);

      if (assistantIds.length !== currentIds.length || new Set(assistantIds).size !== assistantIds.length) {
        throw Errors.validation({
          assistantIds: "assistantIds must contain every active Assistant in this folder exactly once.",
        });
      }
      const known = new Set(currentIds);
      if (assistantIds.some((id) => !known.has(id))) {
        // Deliberately the same message whether the id is unknown, deleted, or another
        // organization's: a distinguishable error would confirm that an id exists elsewhere.
        throw Errors.validation({
          assistantIds: "One or more Assistants do not belong to this folder.",
        });
      }

      // One statement, not one UPDATE per Assistant. A loop is N round trips held inside the
      // transaction -- and therefore N times the window in which the folder's advisory lock
      // is held -- for a list that can hold hundreds. `WITH ORDINALITY` carries the caller's
      // order into the position, and `now()` keeps the timestamp on the database clock like
      // every other write here.
      const orderedValues = sql.join(
        assistantIds.map((assistantId, position) => sql`(${assistantId}::text, ${position}::int)`),
        sql`, `,
      );
      await tx.execute(sql`
        UPDATE assistants AS a
        SET position = ordered.position, updated_at = now()
        FROM (VALUES ${orderedValues}) AS ordered(id, position)
        WHERE a.id = ordered.id AND a.org_id = ${orgId}
      `);

      // Emitted directly rather than through `appendEvents`, which types its event as
      // assistant-routed and would need one event per Assistant. A reorder is a single
      // organization-scoped change to presentation, exactly as folder reordering is, so it is
      // recorded once against the collection and is registered internal-only -- display order
      // is not something to wake a customer's webhook endpoint for.
      const who = actor(context);
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: who.actorType,
        actorId: who.actorId,
        action: "assistant.reordered",
        resourceType: "assistant_folder",
        resourceId: folderId ?? "root",
        requestId: context.requestId,
        metadata: { folderId, assistantIds },
      });
      await emitPlatformEvent(tx, {
        orgId,
        type: "assistant.reordered",
        aggregateId: folderId ?? "root",
        payload: { folderId, assistantIds },
      });
    });
  }

  private async moveWithinTransaction(tx: any, orgId: string, id: string, folderId: string | null, beforeAssistantId: string | null) {
    const [current] = await tx.select({ folderId: assistants.folderId }).from(assistants)
      .where(and(eq(assistants.id, id), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
      .limit(1);
    if (!current) throw Errors.notFound("assistant");

    const targetRows = await tx.select({ id: assistants.id }).from(assistants)
      .where(folderCondition(orgId, folderId))
      .orderBy(asc(assistants.position), asc(assistants.createdAt), asc(assistants.id));
    const ordered = targetRows.map((row: { id: string }) => row.id).filter((targetId: string) => targetId !== id);
    const index = beforeAssistantId ? ordered.indexOf(beforeAssistantId) : 0;
    ordered.splice(index < 0 ? 0 : index, 0, id);

    for (let position = 0; position < ordered.length; position += 1) {
      await tx.update(assistants)
        .set({ position, folderId })
        .where(and(eq(assistants.id, ordered[position]), eq(assistants.orgId, orgId)));
    }
    if (current.folderId !== folderId) await this.compactPositions(tx, orgId, current.folderId);
  }

  private async compactPositions(tx: any, orgId: string, folderId: string | null) {
    const rows = await tx.select({ id: assistants.id }).from(assistants)
      .where(folderCondition(orgId, folderId))
      .orderBy(asc(assistants.position), asc(assistants.createdAt), asc(assistants.id));
    for (let position = 0; position < rows.length; position += 1) {
      await tx.update(assistants).set({ position })
        .where(and(eq(assistants.id, rows[position].id), eq(assistants.orgId, orgId)));
    }
  }

  private async assertFolder(tx: any, orgId: string, folderId: string) {
    const [folder] = await tx.select({ id: assistantFolders.id }).from(assistantFolders)
      .where(and(eq(assistantFolders.id, folderId), eq(assistantFolders.orgId, orgId), isNull(assistantFolders.deletedAt)))
      .limit(1).for("share");
    if (!folder) throw Errors.notFound("assistant_folder");
  }

  /**
   * Confirm a Runtime Server credential may actually be used by this organization.
   *
   * The composite foreign key added in migration 0030 already makes a cross-organization
   * reference impossible to persist, but a foreign key cannot express "not soft-deleted",
   * and a raw FK violation would surface as a 500 rather than a usable validation error.
   * The row is locked FOR SHARE so a concurrent delete cannot land between this check and
   * the write that depends on it.
   *
   * Not-found is returned for a credential belonging to another organization as well as for
   * one that does not exist, so the response cannot be used to probe which credential ids
   * are real in someone else's tenant.
   */
  /**
   * Work out the header values to store, given what the caller submitted.
   *
   * Header values are write-only: reads return "" because the stored value is encrypted and
   * never echoed. A caller editing an unrelated setting therefore round-trips blank values,
   * and treating those as "clear this header" would silently destroy working credentials on
   * an unrelated save. An empty submitted value means KEEP the stored value; removing a
   * header is expressed by dropping its name from the list, which is visible in the UI.
   */
  private async resolveRuntimeServerHeaderValues(
    tx: any,
    orgId: string,
    assistantId: string,
    draftId: string | undefined,
    submitted: { name: string; value: string }[],
  ): Promise<{ name: string; value: string }[]> {
    const needsStored = submitted.some((header) => header.value === "");
    const stored = needsStored
      ? await this.readRuntimeServerHeaderValues(tx, orgId, assistantId, draftId)
      : new Map<string, string>();
    return submitted.map((header) => ({
      name: header.name,
      value: header.value !== "" ? header.value : (stored.get(header.name) ?? ""),
    }));
  }

  /** Decrypt stored header values, preferring the caller's pending draft. */
  private async readRuntimeServerHeaderValues(
    tx: any,
    orgId: string,
    assistantId: string,
    draftId: string | undefined,
  ): Promise<Map<string, string>> {
    const values = new Map<string, string>();
    if (draftId) {
      const rows = await tx.select().from(assistantDraftRuntimeServerHeaders)
        .where(and(
          eq(assistantDraftRuntimeServerHeaders.orgId, orgId),
          eq(assistantDraftRuntimeServerHeaders.draftId, draftId),
        ));
      if (rows.length) {
        for (const row of rows) {
          values.set(row.name, this.encryption.decrypt({
            ciphertext: row.valueCiphertext, iv: row.valueIv, tag: row.valueTag, keyVersion: row.keyVersion,
          }, assistantDraftSecretAad(orgId, assistantId, draftId)));
        }
        return values;
      }
    }
    const rows = await tx.select().from(assistantRuntimeServerHeaders)
      .where(and(
        eq(assistantRuntimeServerHeaders.orgId, orgId),
        eq(assistantRuntimeServerHeaders.assistantId, assistantId),
      ));
    for (const row of rows) {
      values.set(row.name, this.encryption.decrypt({
        ciphertext: row.valueCiphertext, iv: row.valueIv, tag: row.valueTag, keyVersion: row.keyVersion,
      }, assistantSecretAad(orgId, assistantId)));
    }
    return values;
  }

  private async assertRuntimeServerCredentialUsable(tx: any, orgId: string, credentialId: string | null) {
    if (credentialId === null) return;
    const [credential] = await tx.select({
      id: organizationCredentials.id,
      family: organizationCredentials.family,
      providerKey: organizationCredentials.providerKey,
      kind: organizationCredentials.kind,
    }).from(organizationCredentials)
      .where(and(
        eq(organizationCredentials.id, credentialId),
        eq(organizationCredentials.orgId, orgId),
        isNull(organizationCredentials.deletedAt),
      ))
      .limit(1).for("share");
    if (!credential) throw Errors.notFound("credential");

    // Existing but not eligible. A third-party provider key cannot authenticate an arbitrary
    // outbound request to the customer's own server, so attaching one would produce a
    // Runtime Server that silently fails to authenticate at delivery time. Rejected here
    // rather than relying on the picker to omit it, because the picker is advisory and this
    // is the boundary that actually decides.
    if (!hasCapability(
      { family: credential.family, providerKey: credential.providerKey, kind: credential.kind },
      "runtime_server_auth",
    )) {
      throw Errors.validation({
        credentialId: "This credential cannot authenticate Runtime Server requests.",
      });
    }
  }

  private async hydrate(rows: AssistantRow[], principal?: Principal): Promise<AssistantEntity[]> {
    if (!rows.length) return [];
    const ids = rows.map((row) => row.id);
    const orgIds = [...new Set(rows.map((row) => row.orgId))];

    const [parentToolRows, parentFileRows, draftRows] = await Promise.all([
      this.database.db.select().from(assistantInlineTools)
        .where(and(inArray(assistantInlineTools.assistantId, ids), inArray(assistantInlineTools.orgId, orgIds)))
        .orderBy(asc(assistantInlineTools.assistantId), asc(assistantInlineTools.position), asc(assistantInlineTools.id)),
      this.database.db.select().from(assistantFiles)
        .where(and(inArray(assistantFiles.assistantId, ids), inArray(assistantFiles.orgId, orgIds)))
        .orderBy(asc(assistantFiles.assistantId), asc(assistantFiles.position), asc(assistantFiles.fileId)),
      principal?.userId
        ? this.database.db.select().from(assistantDrafts)
          .where(and(inArray(assistantDrafts.assistantId, ids), inArray(assistantDrafts.orgId, orgIds), eq(assistantDrafts.userId, principal.userId)))
        : Promise.resolve([] as AssistantDraftRow[]),
    ]);

    const draftByAssistant = new Map(draftRows.map((draft) => [draft.assistantId, draft]));
    const draftIds = draftRows.map((draft) => draft.id);
    const [draftToolRows, draftFileRows] = draftIds.length
      ? await Promise.all([
        this.database.db.select().from(assistantDraftInlineTools)
          .where(and(inArray(assistantDraftInlineTools.draftId, draftIds), inArray(assistantDraftInlineTools.orgId, orgIds)))
          .orderBy(asc(assistantDraftInlineTools.assistantId), asc(assistantDraftInlineTools.position), asc(assistantDraftInlineTools.id)),
        this.database.db.select().from(assistantDraftFiles)
          .where(and(inArray(assistantDraftFiles.draftId, draftIds), inArray(assistantDraftFiles.orgId, orgIds)))
          .orderBy(asc(assistantDraftFiles.assistantId), asc(assistantDraftFiles.position), asc(assistantDraftFiles.fileId)),
      ])
      : [[], []];

    /**
     * Structured-output attachment, for the whole page in one query per scope.
     *
     * Per-assistant lookups here would be an N+1 on the Assistants list, which is one of the
     * most-requested endpoints in the product.
     */
    const [sharedOutputRows, draftOutputRows] = await Promise.all([
      this.database.db.select().from(assistantStructuredOutputBindings)
        .where(and(
          inArray(assistantStructuredOutputBindings.assistantId, ids),
          inArray(assistantStructuredOutputBindings.orgId, orgIds),
        ))
        .orderBy(asc(assistantStructuredOutputBindings.assistantId), asc(assistantStructuredOutputBindings.position)),
      draftIds.length
        ? this.database.db.select().from(assistantDraftStructuredOutputBindings)
          .where(and(
            inArray(assistantDraftStructuredOutputBindings.draftId, draftIds),
            inArray(assistantDraftStructuredOutputBindings.orgId, orgIds),
          ))
          .orderBy(asc(assistantDraftStructuredOutputBindings.draftId), asc(assistantDraftStructuredOutputBindings.position))
        : Promise.resolve([]),
    ]);
    const sharedOutputsByAssistant = new Map<string, string[]>();
    for (const row of sharedOutputRows) {
      sharedOutputsByAssistant.set(row.assistantId, [
        ...(sharedOutputsByAssistant.get(row.assistantId) ?? []), row.structuredOutputId,
      ]);
    }
    const draftOutputsByDraft = new Map<string, string[]>();
    for (const row of draftOutputRows) {
      draftOutputsByDraft.set(row.draftId, [
        ...(draftOutputsByDraft.get(row.draftId) ?? []), row.structuredOutputId,
      ]);
    }

    const parentToolsByAssistant = new Map<string, AssistantTool[]>();
    for (const tool of parentToolRows) {
      const list = parentToolsByAssistant.get(tool.assistantId) ?? [];
      list.push(toTool(tool));
      parentToolsByAssistant.set(tool.assistantId, list);
    }
    const parentFilesByAssistant = new Map<string, { id: string; name: string; size: string }[]>();
    for (const file of parentFileRows) {
      const list = parentFilesByAssistant.get(file.assistantId) ?? [];
      list.push({ id: file.fileId, name: file.nameSnapshot, size: file.sizeSnapshot });
      parentFilesByAssistant.set(file.assistantId, list);
    }

    const draftToolsByDraft = new Map<string, AssistantTool[]>();
    for (const tool of draftToolRows) {
      const list = draftToolsByDraft.get(tool.draftId) ?? [];
      list.push({
        id: tool.id,
        type: tool.type as AssistantTool["type"],
        name: tool.name,
        description: tool.description,
        enabled: tool.enabled,
        ...(tool.functionName ? { functionName: tool.functionName } : {}),
        ...(tool.destNumber ? { destNumber: tool.destNumber } : {}),
        ...(tool.parameters ? { parameters: tool.parameters } : {}),
      });
      draftToolsByDraft.set(tool.draftId, list);
    }
    const draftFilesByDraft = new Map<string, { id: string; name: string; size: string }[]>();
    for (const file of draftFileRows) {
      const list = draftFilesByDraft.get(file.draftId) ?? [];
      list.push({ id: file.fileId, name: file.nameSnapshot, size: file.sizeSnapshot });
      draftFilesByDraft.set(file.draftId, list);
    }

    return rows.map((row) => {
      const draft = draftByAssistant.get(row.id);
      return {
        id: row.id,
        name: draft?.name ?? row.name,
        version: row.version,
        orgId: row.orgId,
        folderId: row.folderId,
        createdAt: row.createdAt.toISOString(),
        updatedAt: (draft?.updatedAt ?? row.updatedAt).toISOString(),
        transcriber: draft?.transcriber ?? row.transcriber,
        model: draft?.model ?? row.model,
        voice: draft?.voice ?? row.voice,
        tools: draft ? (draftToolsByDraft.get(draft.id) ?? []) : (parentToolsByAssistant.get(row.id) ?? []),
        analysis: draft?.analysis ?? row.analysis,
        advanced: sanitizeAdvanced(draft?.advanced ?? row.advanced),
        // Always the live value: routing configuration is current, never drafted or versioned.
        platformWebhookUrl: row.platformWebhookUrl,
        /**
         * The EFFECTIVE Runtime Server configuration, preferring the caller's draft, so the
         * editor shows what the caller is editing rather than what is published.
         *
         * Header values are presented empty. They are encrypted at rest and never echoed,
         * exactly as `serverUrlSecret` behaves; a read that returned them would put live
         * credentials into every list response and every browser cache.
         */
        runtimeServer: presentRuntimeServer(
          draft?.runtimeServer ?? row.runtimeServer,
          draft ? draft.runtimeServerCredentialId : row.runtimeServerCredentialId,
        ),
        files: draft ? (draftFilesByDraft.get(draft.id) ?? []) : (parentFilesByAssistant.get(row.id) ?? []),
        /**
         * The caller's EFFECTIVE plan: their own draft when it has taken ownership of the
         * selection, otherwise shared live state -- the same rule every other section follows.
         */
        artifactPlan: {
          structuredOutputIds: draft?.structuredOutputBindingsInitialized
            ? (draftOutputsByDraft.get(draft.id) ?? [])
            : (sharedOutputsByAssistant.get(row.id) ?? []),
          structuredOutputs: (draft?.artifactPlanStructuredOutputs ?? row.artifactPlanStructuredOutputs ?? []) as Record<string, unknown>[],
        },
      };
    });
  }

  private async readEffectiveSecret(orgId: string, assistantId: string, principal?: Principal): Promise<string> {
    if (principal?.userId) {
      const [draft] = await this.database.db.select().from(assistantDrafts)
        .where(and(
          eq(assistantDrafts.orgId, orgId),
          eq(assistantDrafts.assistantId, assistantId),
          eq(assistantDrafts.userId, principal.userId),
        )).limit(1);
      if (draft?.serverUrlSecretMode === "clear") return "";
      if (draft?.serverUrlSecretMode === "replace") {
        const [secret] = await this.database.db.select().from(assistantDraftSecrets)
          .where(and(eq(assistantDraftSecrets.orgId, orgId), eq(assistantDraftSecrets.draftId, draft.id))).limit(1);
        // The row may now exist to carry only header values, so the signing-secret columns
        // being absent is a genuine inconsistency with mode "replace", not merely a missing
        // row. Both are the same failure from the caller's perspective.
        if (!secret?.serverUrlSecretCiphertext || !secret.serverUrlSecretIv || !secret.serverUrlSecretTag) {
          throw new ApiError(500, "ASSISTANT_DRAFT_SECRET_MISSING", "Assistant draft secret mode is replace but ciphertext is missing.", { assistantId, draftId: draft.id });
        }
        return this.encryption.decrypt({
          ciphertext: secret.serverUrlSecretCiphertext,
          iv: secret.serverUrlSecretIv,
          tag: secret.serverUrlSecretTag,
          keyVersion: secret.keyVersion,
        }, assistantDraftSecretAad(orgId, assistantId, draft.id));
      }
    }

    const [secret] = await this.database.db.select().from(assistantSecrets)
      .where(and(eq(assistantSecrets.orgId, orgId), eq(assistantSecrets.assistantId, assistantId))).limit(1);
    if (!secret?.serverUrlSecretCiphertext || !secret.serverUrlSecretIv || !secret.serverUrlSecretTag) return "";
    return this.encryption.decrypt({
      ciphertext: secret.serverUrlSecretCiphertext,
      iv: secret.serverUrlSecretIv,
      tag: secret.serverUrlSecretTag,
      keyVersion: secret.keyVersion,
    }, assistantSecretAad(orgId, assistantId));
  }

  private prepareIdempotency(input: IdempotencyInput) {
    let key: string;
    try {
      key = validateIdempotencyKey(input.key);
    } catch (error) {
      throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", error instanceof Error ? error.message : "Invalid Idempotency-Key.");
    }
    return { key, route: input.route, hash: requestHash(input.request) };
  }

  private async findIdempotentAssistant(orgId: string, key: string, route: string, hash: string): Promise<AssistantWithRevision | undefined> {
    const [row] = await this.database.db.select().from(idempotencyKeys).where(and(
      eq(idempotencyKeys.orgId, orgId),
      eq(idempotencyKeys.route, route),
      eq(idempotencyKeys.key, key),
      sql`${idempotencyKeys.expiresAt} > clock_timestamp()`,
    )).limit(1);
    if (!row) return undefined;
    if (row.requestHash !== hash) {
      throw Errors.conflict(
        "IDEMPOTENCY_KEY_REUSED",
        "This Idempotency-Key was already used with a different request.",
        { route },
      );
    }
    if (row.resourceType === "assistant" && row.resourceId) {
      try {
        return await this.get(orgId, row.resourceId);
      } catch (error) {
        if (error instanceof ApiError && error.statusCode === 404) {
          throw Errors.conflict("IDEMPOTENT_RESOURCE_GONE", "The resource created by this idempotent request no longer exists.");
        }
        throw error;
      }
    }
    throw Errors.conflict("IDEMPOTENCY_IN_PROGRESS", "A request with this Idempotency-Key is already in progress.");
  }

  private async appendEvents(
    tx: any,
    context: WriteContext,
    orgId: string,
    eventType: AssistantScopedEventType,
    assistantId: string,
    metadata: Record<string, unknown>,
    /** Audit-only detail: kept out of the platform event payload. */
    auditOnly: Record<string, unknown> = {},
  ) {
    const who = actor(context);
    await tx.insert(auditEvents).values({
      id: newId("audit"),
      orgId,
      actorType: who.actorType,
      actorId: who.actorId,
      action: eventType,
      resourceType: "assistant",
      resourceId: assistantId,
      requestId: context.requestId,
      metadata: { ...metadata, ...auditOnly },
    });
    await emitPlatformEvent(tx, {
      orgId,
      type: eventType,
      aggregateId: assistantId,
      // The Assistant this event is about IS its authoritative routing identity.
      routingAssistantId: assistantId,
      payload: { id: assistantId, ...metadata },
    });
  }
}
