import { assertVoicemailDetectionPublishable } from "./voicemail-detection-publish.js";
import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { assistantVersionOrderKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import {
  assistantDraftFiles,
  assistantDraftInlineTools,
  assistantDraftRuntimeServerHeaders,
  assistantDraftSecrets,
  assistantRuntimeServerHeaders,
  assistantDraftStructuredOutputBindings,
  assistantDraftToolBindings,
  assistantDrafts,
  assistantFiles,
  assistantInlineTools,
  assistantStructuredOutputBindings,
  assistantToolBindings,
  assistantSecrets,
  assistants,
  assistantVersions,
  auditEvents,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { newId } from "../../common/security/ids.js";
import { canonicalJson } from "../../common/security/canonical-json.js";
import { constantTimeEqual } from "../../common/security/hashing.js";
import { AssistantService } from "./assistant.service.js";
import {
  AssistantVersionSnapshotSchema,
  type AssistantArtifactPlanSnapshot,
  type AssistantReusableToolSnapshot,
  type AssistantVersionSnapshot,
  type CreateAssistantVersionInput,
  type PatchAssistantVersionInput,
  type PublishAssistantDraftInput,
  liveAdvancedFromSnapshot,
  snapshotArtifactPlan,
  snapshotReusableTools,
} from "./assistant-version.schemas.js";
import type { AssistantDraftDiff, AssistantVersionDetail, AssistantVersionDiff, AssistantVersionSummary } from "./assistant-version.types.js";
import { comparableAssistantSnapshots, diffJson, userVisibleAssistantSnapshot } from "./assistant-version-diff.js";
import { decodeAssistantPublishReview, encodeAssistantPublishReview } from "./assistant-publish-review.js";
import type { AssistantWithRevision } from "./assistant.types.js";
import { AssistantToolBindingService } from "./assistant-tool-binding.service.js";
import { StructuredOutputBindingService } from "../structured-outputs/structured-output-binding.service.js";
import { assistantDraftSecretAad, assistantSecretAad } from "./assistant-secret-aad.js";
import {
  runtimeServerSnapshotToInput,
  toRuntimeServerSnapshot,
  toStoredRuntimeServerConfig,
  upcastLegacyRuntimeServer,
} from "./runtime-server.schemas.js";
import { assistantVersionSnapshotHash, verifyAssistantVersionSnapshot } from "./assistant-version-integrity.js";
import {
  assertModelParametersPublishable,
  assertModelPublishable,
  assertTranscriberPublishable,
  assertVoicePublishable,
} from "../model-catalog/catalogue-conformance.js";
import { assertProviderCompliance, providerComplianceIssues } from "../model-catalog/provider-compliance.js";
import { readComplianceModeTx } from "../structured-outputs/compliance-policy.service.js";
import { assertModelsNotRetiredTx } from "../model-catalog/model-lifecycle.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import type { AssistantScopedEventType } from "../../common/events/event-catalog.js";

type WriteContext = {
  principal: Principal;
  requestId?: string;
};

type VersionRow = typeof assistantVersions.$inferSelect;
type AssistantRow = typeof assistants.$inferSelect;
type AssistantDraftRow = typeof assistantDrafts.$inferSelect;
type EffectiveAssistantState = {
  revision: number;
  draft: AssistantDraftRow | null;
  name: string;
  transcriber: AssistantRow["transcriber"];
  model: AssistantRow["model"];
  voice: AssistantRow["voice"];
  analysis: AssistantRow["analysis"];
  advanced: AssistantRow["advanced"];
  runtimeServer: AssistantRow["runtimeServer"];
  runtimeServerCredentialId: string | null;
  tools: AssistantVersionSnapshot["tools"];
  toolIds: string[];
  files: AssistantVersionSnapshot["files"];
  reusableTools: AssistantReusableToolSnapshot[];
  /** Saved structured-output attachments and inline definitions, effective for this caller. */
  artifactPlan: AssistantArtifactPlanSnapshot;
  secretMode: "inherit" | "replace" | "clear";
};

function actor(context: WriteContext): { actorType: string; actorId: string } {
  return {
    actorType: context.principal.authType === "session" ? "user" : "api_key",
    actorId: context.principal.actorId,
  };
}

/**
 * A snapshot reduced to the dimensions a given schema version actually owns.
 *
 * `schemaVersion` itself is always dropped: comparing a freshly built V3 against a published
 * V2 must not report a difference merely because the schema grew a field the older version
 * could not have carried.
 */
function comparableBytes(
  snapshot: AssistantVersionSnapshot,
  owns: { reusableTools: boolean; artifactPlan: boolean },
): Record<string, unknown> {
  const { schemaVersion: _schemaVersion, ...rest } = snapshot as Record<string, unknown> & {
    schemaVersion: number;
  };
  if (!owns.reusableTools) delete rest.reusableTools;
  if (!owns.artifactPlan) delete rest.artifactPlan;
  return rest;
}

/**
 * Whether materialized state already equals a selected snapshot.
 *
 * Equivalence is judged only over what the SELECTED snapshot owns. V1 did not version reusable
 * Tool selections and V2 did not version the artifact plan, so holding either to a dimension it
 * never described would report every old version as permanently divergent -- and publishing or
 * restoring one would "repair" state it was never meant to speak for.
 */
function materializedMatchesSnapshot(materialized: AssistantVersionSnapshot, selected: AssistantVersionSnapshot): boolean {
  const owns = {
    reusableTools: selected.schemaVersion >= 2,
    artifactPlan: selected.schemaVersion >= 3,
  };
  return canonicalJson(comparableBytes(materialized, owns)) === canonicalJson(comparableBytes(selected, owns));
}

function toSummary(row: VersionRow, currentPublishedVersionId: string | null): AssistantVersionSummary {
  return {
    id: row.id,
    assistantId: row.assistantId,
    versionNumber: row.versionNumber,
    label: row.label,
    name: row.name,
    description: row.description,
    sourceRevision: row.sourceRevision,
    snapshotHash: row.snapshotHash,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    current: row.id === currentPublishedVersionId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}


@Injectable()
export class AssistantVersionService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    private readonly assistantsService: AssistantService,
    private readonly toolBindings: AssistantToolBindingService,
    private readonly structuredOutputBindings: StructuredOutputBindingService,
  ) {}

  async list(orgId: string, assistantId: string): Promise<AssistantVersionSummary[]> {
    const parent = await this.getAssistantPointer(orgId, assistantId);
    const rows = await this.database.db
      .select()
      .from(assistantVersions)
      .where(and(eq(assistantVersions.orgId, orgId), eq(assistantVersions.assistantId, assistantId)))
      .orderBy(desc(assistantVersions.versionNumber));
    return rows.map((row) => toSummary(row, parent.publishedVersionId));
  }

  async get(orgId: string, assistantId: string, versionId: string): Promise<AssistantVersionDetail> {
    const parent = await this.getAssistantPointer(orgId, assistantId);
    const row = await this.getVersionRow(this.database.db, orgId, assistantId, versionId);
    const snapshot = verifyAssistantVersionSnapshot(row);
    return {
      ...toSummary(row, parent.publishedVersionId),
      snapshotSchemaVersion: row.snapshotSchemaVersion,
      snapshot,
    };
  }

  /** Compare one immutable Assistant version with the immediately preceding stored version. */
  async diff(orgId: string, assistantId: string, versionId: string): Promise<AssistantVersionDiff> {
    const parent = await this.getAssistantPointer(orgId, assistantId);
    const target = await this.getVersionRow(this.database.db, orgId, assistantId, versionId);
    const [base] = await this.database.db.select().from(assistantVersions).where(and(
      eq(assistantVersions.orgId, orgId),
      eq(assistantVersions.assistantId, assistantId),
      lt(assistantVersions.versionNumber, target.versionNumber),
    )).orderBy(desc(assistantVersions.versionNumber)).limit(1);

    if (!base) {
      throw new ApiError(409, "ASSISTANT_VERSION_HAS_NO_PREVIOUS", "The first Assistant version has no previous version to compare against.", {
        assistantId,
        versionId,
        version: target.label,
      });
    }

    const baseSnapshot = verifyAssistantVersionSnapshot(base);
    const targetSnapshot = verifyAssistantVersionSnapshot(target);
    const comparable = comparableAssistantSnapshots(baseSnapshot, targetSnapshot);
    return {
      baseVersion: toSummary(base, parent.publishedVersionId),
      targetVersion: toSummary(target, parent.publishedVersionId),
      changes: diffJson(comparable.before, comparable.after),
      warnings: comparable.warnings,
    };
  }

  /** Return the integrity-checked immutable, secret-free snapshot used by Dashboard JSON export. */
  async exportSnapshot(orgId: string, assistantId: string, versionId: string): Promise<{ label: string; snapshot: AssistantVersionSnapshot }> {
    const row = await this.getVersionRow(this.database.db, orgId, assistantId, versionId);
    return { label: row.label, snapshot: verifyAssistantVersionSnapshot(row) };
  }

  /** Compare the caller's effective autosaved draft with the current published Assistant version. */
  async diffCurrentDraft(orgId: string, assistantId: string, principal: Principal): Promise<AssistantDraftDiff> {
    const userId = principal.userId;
    if (!userId) throw Errors.forbidden("Assistant draft review requires a dashboard user identity.");

    // A publish review is a consistency boundary, not an eventually-consistent preview. Build the
    // parent pointer, private draft, child rows, secret intent, and immutable baseline inside one
    // short transaction. The parent SHARE lock excludes publication/materialization while allowing
    // concurrent readers; buildEffectiveSnapshot locks this user's draft so an autosave cannot
    // change half-way through the multi-query snapshot assembly.
    return this.database.db.transaction(async (tx) => {
      const [assistant] = await tx.select().from(assistants).where(and(
        eq(assistants.id, assistantId),
        eq(assistants.orgId, orgId),
        isNull(assistants.deletedAt),
      )).limit(1).for("share");
      if (!assistant) throw Errors.notFound("assistant");

      const { snapshot, state } = await this.buildEffectiveSnapshot(tx, orgId, assistant, userId);
      const targetHash = assistantVersionSnapshotHash(snapshot);
      let baseVersion: AssistantVersionSummary | null = null;
      let changes;
      let warnings = [] as ReturnType<typeof comparableAssistantSnapshots>["warnings"];

      if (assistant.publishedVersionId) {
        const row = await this.getVersionRow(tx, orgId, assistantId, assistant.publishedVersionId);
        const baseSnapshot = verifyAssistantVersionSnapshot(row);
        const comparable = comparableAssistantSnapshots(baseSnapshot, snapshot);
        baseVersion = toSummary(row, assistant.publishedVersionId);
        changes = diffJson(comparable.before, comparable.after);
        warnings = comparable.warnings;
      } else {
        changes = diffJson({}, userVisibleAssistantSnapshot(snapshot));
      }

      // Operational server secrets are intentionally excluded from immutable version snapshots,
      // but a pending replace/clear is still a user-visible publish side effect and must appear in
      // the review without revealing either old or new secret bytes. Query only existence, never
      // ciphertext/plaintext, so the diff can distinguish add/replace/remove accurately.
      if (state.secretMode !== "inherit") {
        const [materializedSecret] = await tx.select({ assistantId: assistantSecrets.assistantId })
          .from(assistantSecrets)
          .where(and(eq(assistantSecrets.orgId, orgId), eq(assistantSecrets.assistantId, assistantId)))
          .limit(1);
        const hasMaterializedSecret = Boolean(materializedSecret);
        if (state.secretMode === "replace") {
          changes.push(hasMaterializedSecret
            ? { path: "/advanced/serverUrlSecret", kind: "changed", before: "[redacted]", after: "[replacement secret]" }
            : { path: "/advanced/serverUrlSecret", kind: "added", after: "[replacement secret]" });
        } else if (hasMaterializedSecret) {
          changes.push({ path: "/advanced/serverUrlSecret", kind: "removed", before: "[redacted]" });
        }
      }
      changes.sort((a, b) => a.path.localeCompare(b.path));

      return {
        baseVersion,
        effectiveRevision: state.revision,
        hasDraft: Boolean(state.draft),
        reviewToken: encodeAssistantPublishReview({
          v: 1,
          assistantId,
          draftId: state.draft?.id ?? null,
          effectiveRevision: state.revision,
          publishedVersionId: assistant.publishedVersionId,
          snapshotHash: targetHash,
          secretMode: state.secretMode,
        }),
        changes,
        warnings,
      };
    });
  }

  /**
   * Public Vapi-compatible Assistant responses expose `latestVersion` separately from the
   * legacy/materialized `version` field. A newly-created/unpublished Assistant has null; once
   * published this is the immutable label referenced by publishedVersionId. Resolve it from
   * the version table rather than trusting the denormalized display label so pointer/history
   * corruption is detected instead of silently leaked through the public API.
   */
  async latestLabelsForAssistants(orgId: string, assistantIds: readonly string[]): Promise<Map<string, string | null>> {
    const ids = [...new Set(assistantIds)];
    if (!ids.length) return new Map();

    const parents = await this.database.db.select({
      id: assistants.id,
      publishedVersionId: assistants.publishedVersionId,
    }).from(assistants).where(and(
      eq(assistants.orgId, orgId),
      inArray(assistants.id, ids),
      isNull(assistants.deletedAt),
    ));

    const publishedIds = parents.flatMap((row) => row.publishedVersionId ? [row.publishedVersionId] : []);
    const versionRows = publishedIds.length
      ? await this.database.db.select({
        id: assistantVersions.id,
        assistantId: assistantVersions.assistantId,
        label: assistantVersions.label,
      }).from(assistantVersions).where(and(
        eq(assistantVersions.orgId, orgId),
        inArray(assistantVersions.id, publishedIds),
      ))
      : [];
    const versionById = new Map(versionRows.map((row) => [row.id, row]));

    const result = new Map<string, string | null>();
    for (const parent of parents) {
      if (!parent.publishedVersionId) {
        result.set(parent.id, null);
        continue;
      }
      const published = versionById.get(parent.publishedVersionId);
      if (!published || published.assistantId !== parent.id) {
        throw new ApiError(500, "ASSISTANT_VERSION_POINTER_BROKEN", "Assistant published version pointer is invalid.", {
          assistantId: parent.id,
          publishedVersionId: parent.publishedVersionId,
        });
      }
      result.set(parent.id, published.label);
    }
    return result;
  }

  /**
   * Ensure the Assistant has a real published baseline before a first-class draft is forked.
   *
   * Current Vapi draft semantics define baseVersion as a published version label and lazily
   * establish the parent's current version when an Assistant has never been versioned. This
   * method is transaction-scoped so baseline creation and draft creation can commit or roll
   * back together; callers must not create the draft in a separate transaction.
   *
   * API-key callers intentionally produce a published version whose user actor is null. The
   * immutable audit/outbox actor still records the concrete API key through WriteContext.
   */
  async ensureBaselineForDraftTx(
    tx: any,
    orgId: string,
    assistantId: string,
    context: WriteContext,
  ): Promise<{ assistant: AssistantRow; version: VersionRow }> {
    await lockTextKeys(tx, [assistantVersionOrderKey(orgId, assistantId)]);
    const [assistant] = await tx.select().from(assistants)
      .where(and(
        eq(assistants.id, assistantId),
        eq(assistants.orgId, orgId),
        isNull(assistants.deletedAt),
      ))
      .limit(1)
      .for("update");
    if (!assistant) throw Errors.notFound("assistant");

    if (assistant.publishedVersionId) {
      const [version] = await tx.select().from(assistantVersions).where(and(
        eq(assistantVersions.id, assistant.publishedVersionId),
        eq(assistantVersions.orgId, orgId),
        eq(assistantVersions.assistantId, assistantId),
      )).limit(1).for("share");
      if (!version || version.publishedAt === null) {
        throw new ApiError(500, "ASSISTANT_VERSION_POINTER_BROKEN", "Assistant published version pointer is invalid.", {
          assistantId,
          publishedVersionId: assistant.publishedVersionId,
        });
      }
      // Reading verifies both schema and integrity hash before the version becomes a draft base.
      verifyAssistantVersionSnapshot(version);
      return { assistant: assistant as AssistantRow, version: version as VersionRow };
    }

    const { snapshot, state } = await this.buildEffectiveSnapshot(tx, orgId, assistant as AssistantRow, undefined);
    const hash = assistantVersionSnapshotHash(snapshot);
    const [counter] = await tx.select({ maxVersion: sql<number>`coalesce(max(${assistantVersions.versionNumber}), 0)::int` })
      .from(assistantVersions)
      .where(and(eq(assistantVersions.orgId, orgId), eq(assistantVersions.assistantId, assistantId)));
    const versionNumber = (counter?.maxVersion ?? 0) + 1;
    const label = `v${versionNumber}`;
    const versionId = newId("assistantVersion");
    const now = new Date();

    const [version] = await tx.insert(assistantVersions).values({
      id: versionId,
      orgId,
      assistantId,
      versionNumber,
      label,
      name: "Baseline",
      description: "Automatically established before the first Assistant draft.",
      sourceRevision: state.revision,
      snapshotSchemaVersion: snapshot.schemaVersion,
      snapshot,
      snapshotHash: hash,
      createdByUserId: context.principal.userId ?? null,
      publishedAt: now,
      publishedByUserId: context.principal.userId ?? null,
      createdAt: now,
      updatedAt: now,
    }).returning();
    if (!version) throw new ApiError(500, "ASSISTANT_BASELINE_CREATE_FAILED", "Assistant baseline version could not be created.");

    const nextRevision = assistant.revision + 1;
    const [updated] = await tx.update(assistants).set({
      publishedVersionId: version.id,
      publishedAt: now,
      version: label,
      revision: nextRevision,
      updatedAt: now,
    }).where(and(
      eq(assistants.id, assistantId),
      eq(assistants.orgId, orgId),
      eq(assistants.revision, assistant.revision),
      isNull(assistants.deletedAt),
    )).returning();
    if (!updated) throw Errors.preconditionFailed({ expectedRevision: assistant.revision });

    await this.appendEvents(tx, context, orgId, "assistant.version.created", assistantId, {
      versionId,
      versionNumber,
      label,
      sourceRevision: state.revision,
      snapshotHash: hash,
      baseline: true,
    });
    await this.appendEvents(tx, context, orgId, "assistant.version.published", assistantId, {
      versionId,
      versionNumber,
      label,
      previousPublishedVersionId: null,
      revision: nextRevision,
      baseline: true,
    });

    return { assistant: updated as AssistantRow, version: version as VersionRow };
  }

  async resolveDraftBaseTx(
    tx: any,
    orgId: string,
    assistantId: string,
    requestedBaseVersion: string | undefined,
    context: WriteContext,
  ): Promise<{ assistant: AssistantRow; version: VersionRow; snapshot: AssistantVersionSnapshot }> {
    if (requestedBaseVersion === undefined) {
      const resolved = await this.ensureBaselineForDraftTx(tx, orgId, assistantId, context);
      return { ...resolved, snapshot: verifyAssistantVersionSnapshot(resolved.version) };
    }

    await lockTextKeys(tx, [assistantVersionOrderKey(orgId, assistantId)]);
    const [assistant] = await tx.select().from(assistants)
      .where(and(
        eq(assistants.id, assistantId),
        eq(assistants.orgId, orgId),
        isNull(assistants.deletedAt),
      ))
      .limit(1)
      .for("share");
    if (!assistant) throw Errors.notFound("assistant");

    const [version] = await tx.select().from(assistantVersions).where(and(
      eq(assistantVersions.orgId, orgId),
      eq(assistantVersions.assistantId, assistantId),
      eq(assistantVersions.label, requestedBaseVersion),
    )).limit(1).for("share");
    if (!version || version.publishedAt === null) {
      throw new ApiError(404, "ASSISTANT_BASE_VERSION_NOT_FOUND", "Published Assistant baseVersion was not found.", {
        assistantId,
        baseVersion: requestedBaseVersion,
      });
    }
    return {
      assistant: assistant as AssistantRow,
      version: version as VersionRow,
      snapshot: verifyAssistantVersionSnapshot(version),
    };
  }

  /** Capture the assistant draft exactly as it exists at one committed revision. */
  async capture(
    orgId: string,
    assistantId: string,
    input: CreateAssistantVersionInput,
    context: WriteContext,
  ): Promise<AssistantVersionDetail> {
    let createdId = "";
    await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [assistantVersionOrderKey(orgId, assistantId)]);
      const [assistant] = await tx.select().from(assistants)
        .where(and(eq(assistants.id, assistantId), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1)
        .for("update");
      if (!assistant) throw Errors.notFound("assistant");

      const { snapshot, state } = await this.buildEffectiveSnapshot(tx, orgId, assistant, context.principal.userId);
      const hash = assistantVersionSnapshotHash(snapshot);
      const [counter] = await tx.select({ maxVersion: sql<number>`coalesce(max(${assistantVersions.versionNumber}), 0)::int` })
        .from(assistantVersions)
        .where(and(eq(assistantVersions.orgId, orgId), eq(assistantVersions.assistantId, assistantId)));
      const versionNumber = (counter?.maxVersion ?? 0) + 1;
      const label = `v${versionNumber}`;
      createdId = newId("assistantVersion");
      const now = new Date();

      await tx.insert(assistantVersions).values({
        id: createdId,
        orgId,
        assistantId,
        versionNumber,
        label,
        name: input.name ?? "Untitled version",
        description: input.description ?? "",
        sourceRevision: state.revision,
        snapshotSchemaVersion: snapshot.schemaVersion,
        snapshot,
        snapshotHash: hash,
        createdByUserId: context.principal.userId ?? null,
        createdAt: now,
        updatedAt: now,
      });

      await this.appendEvents(tx, context, orgId, "assistant.version.created", assistantId, {
        versionId: createdId,
        versionNumber,
        label,
        sourceRevision: state.revision,
        snapshotHash: hash,
      });
    });
    return this.get(orgId, assistantId, createdId);
  }

  async updateMetadata(
    orgId: string,
    assistantId: string,
    versionId: string,
    input: PatchAssistantVersionInput,
    context: WriteContext,
  ): Promise<AssistantVersionDetail> {
    await this.database.db.transaction(async (tx) => {
      await this.assertAssistant(tx, orgId, assistantId);
      const [updated] = await tx.update(assistantVersions)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          updatedAt: new Date(),
        })
        .where(and(
          eq(assistantVersions.id, versionId),
          eq(assistantVersions.orgId, orgId),
          eq(assistantVersions.assistantId, assistantId),
        ))
        .returning({ id: assistantVersions.id });
      if (!updated) throw Errors.notFound("assistant_version");
      await this.appendEvents(tx, context, orgId, "assistant.version.metadata.updated", assistantId, {
        versionId,
        changedFields: Object.keys(input),
      });
    });
    return this.get(orgId, assistantId, versionId);
  }

  /**
   * Publish the caller's effective Assistant draft atomically.
   *
   * Dashboard drafts are per-user. If the caller has a draft, every successful Publish
   * creates the next immutable current version, materializes only that caller's state, applies
   * their pending secret intent, and consumes only their draft. Other users' drafts survive.
   * When no caller draft exists, an unchanged already-published materialized state is a true
   * retry-safe no-op; legacy shared/API-key edits still publish as the next version.
   */
  async publishCurrentDraft(
    orgId: string,
    assistantId: string,
    input: PublishAssistantDraftInput,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<{ version: AssistantVersionDetail; assistant: AssistantWithRevision; createdVersion: boolean }> {
    const userId = context.principal.userId;
    if (!userId) throw Errors.forbidden("Publishing assistant versions requires a dashboard user identity.");

    let selectedVersionId = "";
    let createdVersion = false;

    await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [assistantVersionOrderKey(orgId, assistantId)]);
      const [assistant] = await tx.select().from(assistants)
        .where(and(eq(assistants.id, assistantId), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1).for("update");
      if (!assistant) throw Errors.notFound("assistant");

      const { snapshot, state } = await this.buildEffectiveSnapshot(tx, orgId, assistant, userId);
      if (expectedRevision !== undefined && state.revision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: state.revision });
      }
      const hash = assistantVersionSnapshotHash(snapshot);
      if (input.reviewToken) {
        const reviewed = decodeAssistantPublishReview(input.reviewToken);
        const reviewMatches = reviewed
          && reviewed.assistantId === assistantId
          && reviewed.draftId === (state.draft?.id ?? null)
          && reviewed.effectiveRevision === state.revision
          && reviewed.publishedVersionId === assistant.publishedVersionId
          && reviewed.snapshotHash === hash
          && reviewed.secretMode === state.secretMode;
        if (!reviewMatches) {
          throw new ApiError(412, "ASSISTANT_PUBLISH_REVIEW_STALE", "Assistant changed after the publish review was loaded. Review the latest changes before publishing.", {
            assistantId,
            currentRevision: state.revision,
            currentPublishedVersionId: assistant.publishedVersionId,
          });
        }
      }

      // A Publish that would change nothing must not mint a version. Selecting a knowledge-base
      // file and unselecting it before publishing leaves an empty draft row behind, and gating
      // this on `!state.draft` published that round trip as a phantom v2 whose snapshot was
      // byte-identical to v1.
      //
      // Compared ONLY against the currently published version, never an arbitrary historical
      // one. Suppressing here leaves `publishedVersionId` exactly where it is; matching some
      // older version would drag the pointer backwards underneath everything that resolves
      // through it.
      //
      // Byte equality alone is not sufficient, because two dimensions of a draft never reach
      // the snapshot and are applied only by publishing:
      //   - pending signing-secret intent (`secretMode`), since the snapshot carries a
      //     credential reference rather than any secret value; and
      //   - Runtime Server header VALUES, since the snapshot carries `headerNames` only.
      // A no-op decided on bytes alone would consume the draft holding them and silently
      // discard a secret rotation.
      if (assistant.publishedVersionId && state.secretMode === "inherit") {
        const [published] = await tx.select().from(assistantVersions).where(and(
          eq(assistantVersions.id, assistant.publishedVersionId),
          eq(assistantVersions.orgId, orgId),
          eq(assistantVersions.assistantId, assistantId),
        )).limit(1);
        if (!published) {
          throw new ApiError(500, "ASSISTANT_PUBLISHED_VERSION_MISSING", "Assistant published-version pointer is invalid.");
        }
        const publishedSnapshot = verifyAssistantVersionSnapshot(published);
        if (published.snapshotHash === hash
          && canonicalJson(publishedSnapshot) === canonicalJson(snapshot)
          && await this.draftHeaderValuesMatchLive(tx, orgId, assistantId, state.draft)) {
          // The draft is provably indistinguishable from what is already published, so it is
          // consumed rather than left behind -- otherwise the editor would keep reporting
          // unpublished changes against a version that already matches it, and every retry
          // would land back here.
          if (state.draft) {
            await tx.delete(assistantDrafts).where(and(
              eq(assistantDrafts.id, state.draft.id),
              eq(assistantDrafts.orgId, orgId),
              eq(assistantDrafts.assistantId, assistantId),
              eq(assistantDrafts.userId, userId),
            ));
          }
          selectedVersionId = published.id;
          return;
        }
      }

      // Judged only now, when a NEW version is about to be minted. The no-op above returns first,
      // so re-publishing bytes that are already the current version is never refused.
      assertModelPublishable(snapshot);
      assertModelParametersPublishable(snapshot);
      assertTranscriberPublishable(snapshot);
      assertVoicePublishable(snapshot);
      assertVoicemailDetectionPublishable(snapshot);
      // A known-retired model cannot be minted into a new version (authoritative registry only).
      await assertModelsNotRetiredTx(tx, [{ snapshot }]);
      const publishMode = await readComplianceModeTx(tx, orgId);
      assertProviderCompliance(publishMode, providerComplianceIssues(publishMode, snapshot));

      const [counter] = await tx.select({ maxVersion: sql<number>`coalesce(max(${assistantVersions.versionNumber}), 0)::int` })
        .from(assistantVersions)
        .where(and(eq(assistantVersions.orgId, orgId), eq(assistantVersions.assistantId, assistantId)));
      const versionNumber = (counter?.maxVersion ?? 0) + 1;
      const label = `v${versionNumber}`;
      const versionId = newId("assistantVersion");
      const now = new Date();

      await tx.insert(assistantVersions).values({
        id: versionId,
        orgId,
        assistantId,
        versionNumber,
        label,
        name: input.name ?? "Untitled version",
        description: input.description ?? "",
        sourceRevision: state.revision,
        snapshotSchemaVersion: snapshot.schemaVersion,
        snapshot,
        snapshotHash: hash,
        createdByUserId: userId,
        publishedAt: now,
        publishedByUserId: userId,
        createdAt: now,
        updatedAt: now,
      });
      selectedVersionId = versionId;
      createdVersion = true;

      if (state.draft) {
        await this.materializeState(tx, orgId, assistant, state, snapshot, now);
        await this.materializeDraftSecret(tx, orgId, assistantId, state, now);
      }

      const nextRevision = Math.max(assistant.revision, state.revision) + 1;
      const updated = await tx.update(assistants).set({
        ...(state.draft ? {
          name: snapshot.name,
          transcriber: snapshot.transcriber,
          model: snapshot.model,
          voice: snapshot.voice,
          analysis: snapshot.analysis,
          advanced: liveAdvancedFromSnapshot(snapshot.advanced),
          runtimeServer: state.runtimeServer,
          runtimeServerCredentialId: state.runtimeServerCredentialId,
        } : {}),
        publishedVersionId: versionId,
        publishedAt: now,
        version: label,
        revision: nextRevision,
        updatedAt: now,
      }).where(and(
        eq(assistants.id, assistantId),
        eq(assistants.orgId, orgId),
        eq(assistants.revision, assistant.revision),
        isNull(assistants.deletedAt),
      )).returning({ revision: assistants.revision });
      if (updated.length !== 1) throw Errors.preconditionFailed({ expectedRevision: state.revision });

      if (state.draft) {
        await tx.delete(assistantDrafts).where(and(
          eq(assistantDrafts.id, state.draft.id),
          eq(assistantDrafts.orgId, orgId),
          eq(assistantDrafts.assistantId, assistantId),
          eq(assistantDrafts.userId, userId),
        ));
      }

      await this.appendEvents(tx, context, orgId, "assistant.version.created", assistantId, {
        versionId,
        versionNumber,
        label,
        name: input.name ?? "Untitled version",
        sourceRevision: state.revision,
        snapshotHash: hash,
        ...(state.draft ? { draftId: state.draft.id, basedOnVersionId: state.draft.basedOnVersionId } : {}),
      });
      await this.appendEvents(tx, context, orgId, "assistant.version.published", assistantId, {
        versionId,
        versionNumber,
        label,
        previousPublishedVersionId: assistant.publishedVersionId,
        revision: nextRevision,
        ...(state.draft ? { consumedDraftId: state.draft.id } : {}),
      });
    });

    if (!selectedVersionId) {
      throw new ApiError(500, "ASSISTANT_VERSION_PUBLISH_FAILED", "Assistant publish did not select a version.");
    }
    const [version, assistant] = await Promise.all([
      this.get(orgId, assistantId, selectedVersionId),
      this.assistantsService.get(orgId, assistantId, context.principal),
    ]);
    return { version, assistant, createdVersion };
  }

  /**
   * Discard only the signed-in user's unpublished Assistant draft.
   *
   * The live/materialized Assistant and every teammate draft stay untouched. Draft child rows
   * (inline tools, reusable Tool bindings, file selections, and encrypted draft-secret material)
   * are deleted by database cascades. With no caller draft this is a retry-safe no-op.
   */
  async discardCurrentDraft(
    orgId: string,
    assistantId: string,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<AssistantWithRevision> {
    const userId = context.principal.userId;
    if (!userId) throw Errors.forbidden("Discarding assistant drafts requires a dashboard user identity.");

    await this.database.db.transaction(async (tx) => {
      const [assistant] = await tx.select().from(assistants)
        .where(and(eq(assistants.id, assistantId), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1).for("share");
      if (!assistant) throw Errors.notFound("assistant");

      const [draft] = await tx.select().from(assistantDrafts)
        .where(and(
          eq(assistantDrafts.orgId, orgId),
          eq(assistantDrafts.assistantId, assistantId),
          eq(assistantDrafts.userId, userId),
        ))
        .limit(1).for("update");

      const currentRevision = draft?.revision ?? assistant.revision;
      if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision });
      }
      if (!draft) return;

      const removed = await tx.delete(assistantDrafts).where(and(
        eq(assistantDrafts.id, draft.id),
        eq(assistantDrafts.orgId, orgId),
        eq(assistantDrafts.assistantId, assistantId),
        eq(assistantDrafts.userId, userId),
        eq(assistantDrafts.revision, draft.revision),
      )).returning({ id: assistantDrafts.id });
      if (removed.length !== 1) {
        throw Errors.preconditionFailed({ expectedRevision: draft.revision });
      }

      await this.appendEvents(tx, context, orgId, "assistant.draft.discarded", assistantId, {
        discardedDraftId: draft.id,
        discardedDraftRevision: draft.revision,
        basedOnVersionId: draft.basedOnVersionId,
        serverUrlSecretMode: draft.serverUrlSecretMode,
      });
    });

    return this.assistantsService.get(orgId, assistantId, context.principal);
  }

  /**
   * Publish one already-captured immutable version as the shared live Assistant state.
   *
   * This is intentionally different from Restore: publishing an existing checkpoint reuses that
   * exact version id, while Restore-from-history creates a brand-new current version. Publishing
   * never consumes or rewrites any editor's per-user draft, but the selected snapshot must be
   * materialized into the shared Assistant row so the published pointer/label can never disagree
   * with the configuration returned by the public API. Operational secrets and folder placement
   * remain outside version snapshots and are preserved.
   */
  async publish(
    orgId: string,
    assistantId: string,
    versionId: string,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<{ version: AssistantVersionDetail; assistant: AssistantWithRevision }> {
    const userId = context.principal.userId;
    if (!userId) throw Errors.forbidden("Publishing assistant versions requires a dashboard user identity.");

    await this.database.db.transaction(async (tx) => {
      const [assistant] = await tx.select().from(assistants)
        .where(and(eq(assistants.id, assistantId), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1)
        .for("update");
      if (!assistant) throw Errors.notFound("assistant");

      const { state: callerState } = await this.buildEffectiveSnapshot(tx, orgId, assistant, userId);
      if (expectedRevision !== undefined && callerState.revision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: callerState.revision });
      }

      const version = await this.getVersionRow(tx, orgId, assistantId, versionId, true);
      const selectedSnapshot = verifyAssistantVersionSnapshot(version);
      const { snapshot: materializedSnapshot } = await this.buildEffectiveSnapshot(tx, orgId, assistant);
      const materializedMatchesSelected = materializedMatchesSnapshot(materializedSnapshot, selectedSnapshot);

      // True retry/no-op only when both the pointer and shared bytes already agree. If an API-key
      // or legacy path drifted materialized bytes while leaving the pointer untouched, publishing
      // Current repairs that inconsistency instead of silently returning a lying version label.
      if (assistant.publishedVersionId === versionId && materializedMatchesSelected) return;

      const now = new Date();
      if (!version.publishedAt) {
        // First publication of a captured checkpoint is a NEW publish, so it is judged. Moving the
        // pointer back to a version that was already published is not: that version already ran,
        // and decision 1 keeps it runnable.
        assertModelPublishable(selectedSnapshot);
        assertModelParametersPublishable(selectedSnapshot);
        assertTranscriberPublishable(selectedSnapshot);
        assertVoicePublishable(selectedSnapshot);
        assertVoicemailDetectionPublishable(selectedSnapshot);
        await assertModelsNotRetiredTx(tx, [{ snapshot: selectedSnapshot }]);
        const firstPublishMode = await readComplianceModeTx(tx, orgId);
        assertProviderCompliance(firstPublishMode, providerComplianceIssues(firstPublishMode, selectedSnapshot));
        await tx.update(assistantVersions).set({
          publishedAt: now,
          publishedByUserId: userId,
          updatedAt: now,
        }).where(and(
          eq(assistantVersions.id, versionId),
          eq(assistantVersions.orgId, orgId),
          eq(assistantVersions.assistantId, assistantId),
        ));
      }

      // Captured snapshots intentionally do not retain live inline child ids. Materializing a
      // selected checkpoint therefore regenerates those editor identities, just like historical
      // Restore, while immutable snapshot bytes remain unchanged.
      await this.materializeState(tx, orgId, assistant, { ...callerState, toolIds: [] }, selectedSnapshot, now);
      const nextRevision = Math.max(assistant.revision, callerState.revision) + 1;
      const updated = await tx.update(assistants).set({
        name: selectedSnapshot.name,
        transcriber: selectedSnapshot.transcriber,
        model: selectedSnapshot.model,
        voice: selectedSnapshot.voice,
        analysis: selectedSnapshot.analysis,
        advanced: liveAdvancedFromSnapshot(selectedSnapshot.advanced),
        publishedVersionId: versionId,
        publishedAt: now,
        version: version.label,
        revision: nextRevision,
        updatedAt: now,
      }).where(and(
        eq(assistants.id, assistantId),
        eq(assistants.orgId, orgId),
        eq(assistants.revision, assistant.revision),
        isNull(assistants.deletedAt),
      )).returning({ revision: assistants.revision });
      if (updated.length !== 1) {
        throw Errors.preconditionFailed({ expectedRevision: callerState.revision, currentRevision: assistant.revision });
      }

      await this.appendEvents(tx, context, orgId, "assistant.version.published", assistantId, {
        versionId,
        versionNumber: version.versionNumber,
        label: version.label,
        previousPublishedVersionId: assistant.publishedVersionId,
        materializedSnapshot: true,
        regeneratedInlineToolIds: true,
        preservedCallerDraft: Boolean(callerState.draft),
        revision: nextRevision,
      });
    });

    // The caller's draft, when present, still overlays shared bytes in the dashboard response;
    // public/API-key reads see the newly materialized selected version immediately.
    const [version, assistant] = await Promise.all([
      this.get(orgId, assistantId, versionId),
      this.assistantsService.get(orgId, assistantId, context.principal),
    ]);
    return { version, assistant };
  }

  /**
   * Current Vapi-compatible Assistant restore semantics.
   *
   * Restoring an earlier version immediately creates a NEW immutable current version from the
   * historical snapshot. The caller's per-user draft is discarded; other users' drafts remain.
   * Draft secret intents are intentionally discarded, while the already-materialized encrypted
   * Assistant secret and shared folder placement remain untouched. Restoring the already-current
   * version discards only the caller's divergent draft; if there is no divergence it is a no-op.
   */
  async restore(
    orgId: string,
    assistantId: string,
    versionId: string,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<AssistantWithRevision> {
    const userId = context.principal.userId;
    if (!userId) throw Errors.forbidden("Restoring assistant versions requires a dashboard user identity.");

    await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [assistantVersionOrderKey(orgId, assistantId)]);
      const [assistant] = await tx.select().from(assistants)
        .where(and(eq(assistants.id, assistantId), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
        .limit(1).for("update");
      if (!assistant) throw Errors.notFound("assistant");

      const { state: callerState } = await this.buildEffectiveSnapshot(tx, orgId, assistant, userId);
      if (expectedRevision !== undefined && callerState.revision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: callerState.revision });
      }

      const sourceVersion = await this.getVersionRow(tx, orgId, assistantId, versionId, true);
      const snapshot = verifyAssistantVersionSnapshot(sourceVersion);
      const { snapshot: materializedSnapshot } = await this.buildEffectiveSnapshot(tx, orgId, assistant);
      const materializedMatchesSource = materializedMatchesSnapshot(materializedSnapshot, snapshot);
      /**
       * A historical version becomes a brand-new CURRENT version, so it must be a complete
       * description of live state -- and older schema versions are not complete.
       *
       * V1 did not own reusable Tool selections; V2 did not own the artifact plan. Each missing
       * dimension is filled from what is materialized immediately before the restore, never
       * from empty: reading historical silence as "detach everything" would delete attachments
       * the customer made after that version was published, which is not what restoring an
       * older configuration asks for. The immutable source checkpoint is never rewritten.
       */
      const restoredSnapshot: AssistantVersionSnapshot = snapshot.schemaVersion === 3
        ? snapshot
        : AssistantVersionSnapshotSchema.parse({
          ...snapshot,
          schemaVersion: 3,
          reusableTools: snapshotReusableTools(snapshot) ?? snapshotReusableTools(materializedSnapshot) ?? [],
          artifactPlan: snapshotArtifactPlan(materializedSnapshot)
            ?? { structuredOutputIds: [], structuredOutputs: [] },
        });
      const now = new Date();

      // Restoring Current is equivalent to discarding the caller's draft. It must not create a
      // duplicate history entry, and pending draft secret replacement/clear intent is discarded.
      if (assistant.publishedVersionId === versionId && materializedMatchesSource) {
        if (!callerState.draft) return;
        await tx.delete(assistantDrafts).where(and(
          eq(assistantDrafts.id, callerState.draft.id),
          eq(assistantDrafts.orgId, orgId),
          eq(assistantDrafts.assistantId, assistantId),
          eq(assistantDrafts.userId, userId),
        ));
        await this.appendEvents(tx, context, orgId, "assistant.version.restored", assistantId, {
          restoredFromVersionId: sourceVersion.id,
          restoredFromVersionNumber: sourceVersion.versionNumber,
          restoredFromLabel: sourceVersion.label,
          currentVersionUnchanged: true,
          discardedDraftId: callerState.draft.id,
          revision: assistant.revision,
        });
        return;
      }

      // A direct API-key/shared edit can make materialized bytes drift from the current version.
      // Restoring Current repairs those bytes without manufacturing another immutable version.
      if (assistant.publishedVersionId === versionId) {
        await this.materializeState(tx, orgId, assistant, { ...callerState, toolIds: [] }, restoredSnapshot, now);
        const nextRevision = Math.max(assistant.revision, callerState.revision) + 1;
        const updated = await tx.update(assistants).set({
          name: snapshot.name,
          transcriber: snapshot.transcriber,
          model: snapshot.model,
          voice: snapshot.voice,
          analysis: snapshot.analysis,
          advanced: liveAdvancedFromSnapshot(snapshot.advanced),
          revision: nextRevision,
          updatedAt: now,
        }).where(and(
          eq(assistants.id, assistantId),
          eq(assistants.orgId, orgId),
          eq(assistants.revision, assistant.revision),
          isNull(assistants.deletedAt),
        )).returning({ revision: assistants.revision });
        if (updated.length !== 1) throw Errors.preconditionFailed({ expectedRevision: callerState.revision });
        if (callerState.draft) {
          await tx.delete(assistantDrafts).where(and(
            eq(assistantDrafts.id, callerState.draft.id),
            eq(assistantDrafts.userId, userId),
          ));
        }
        await this.appendEvents(tx, context, orgId, "assistant.version.restored", assistantId, {
          restoredFromVersionId: sourceVersion.id,
          restoredFromVersionNumber: sourceVersion.versionNumber,
          restoredFromLabel: sourceVersion.label,
          currentVersionUnchanged: true,
          repairedMaterializedState: true,
          ...(callerState.draft ? { discardedDraftId: callerState.draft.id } : {}),
          revision: nextRevision,
        });
        return;
      }

      // Historical restore: copy historical bytes into a brand-new immutable/current version.
      // Minting a new current version is a publish, so it is judged; the two branches above only
      // repoint to or repair the version that is already current, and are not.
      assertModelPublishable(restoredSnapshot);
      assertModelParametersPublishable(restoredSnapshot);
      assertTranscriberPublishable(restoredSnapshot);
      assertVoicePublishable(restoredSnapshot);
      assertVoicemailDetectionPublishable(restoredSnapshot);
      await assertModelsNotRetiredTx(tx, [{ snapshot: restoredSnapshot }]);
      const restoreMode = await readComplianceModeTx(tx, orgId);
      assertProviderCompliance(restoreMode, providerComplianceIssues(restoreMode, restoredSnapshot));
      const [counter] = await tx.select({ maxVersion: sql<number>`coalesce(max(${assistantVersions.versionNumber}), 0)::int` })
        .from(assistantVersions)
        .where(and(eq(assistantVersions.orgId, orgId), eq(assistantVersions.assistantId, assistantId)));
      const newVersionNumber = (counter?.maxVersion ?? 0) + 1;
      const newLabel = `v${newVersionNumber}`;
      const newVersionId = newId("assistantVersion");
      const hash = assistantVersionSnapshotHash(restoredSnapshot);
      await tx.insert(assistantVersions).values({
        id: newVersionId,
        orgId,
        assistantId,
        versionNumber: newVersionNumber,
        label: newLabel,
        name: "Untitled version",
        description: "",
        sourceRevision: callerState.revision,
        snapshotSchemaVersion: restoredSnapshot.schemaVersion,
        snapshot: restoredSnapshot,
        snapshotHash: hash,
        createdByUserId: userId,
        publishedAt: now,
        publishedByUserId: userId,
        createdAt: now,
        updatedAt: now,
      });

      // Snapshots published before the Runtime Server model existed carry the destination as
      // `advanced.serverUrl`; upcasting rather than failing is what keeps every historical
      // version restorable into a coherent configuration.
      const restoredRuntimeServer = restoredSnapshot.runtimeServer
        ? toStoredRuntimeServerConfig(runtimeServerSnapshotToInput(restoredSnapshot.runtimeServer))
        : upcastLegacyRuntimeServer((restoredSnapshot.advanced as { serverUrl?: unknown } | undefined)?.serverUrl);

      // Historical restore deliberately regenerates inline editor identities. Version snapshots
      // contain configuration, not live child-row IDs.
      await this.materializeState(tx, orgId, assistant, { ...callerState, toolIds: [] }, restoredSnapshot, now);
      const nextRevision = Math.max(assistant.revision, callerState.revision) + 1;
      const updated = await tx.update(assistants).set({
        name: restoredSnapshot.name,
        transcriber: restoredSnapshot.transcriber,
        model: restoredSnapshot.model,
        voice: restoredSnapshot.voice,
        analysis: restoredSnapshot.analysis,
        advanced: liveAdvancedFromSnapshot(restoredSnapshot.advanced),
        runtimeServer: restoredRuntimeServer,
        // A credential revoked since that version was published must not be silently
        // reattached by a restore; the operator reattaches deliberately. Restoring
        // configuration must never resurrect a reference the organization has revoked.
        runtimeServerCredentialId: null,
        publishedVersionId: newVersionId,
        publishedAt: now,
        version: newLabel,
        revision: nextRevision,
        updatedAt: now,
      }).where(and(
        eq(assistants.id, assistantId),
        eq(assistants.orgId, orgId),
        eq(assistants.revision, assistant.revision),
        isNull(assistants.deletedAt),
      )).returning({ revision: assistants.revision });
      if (updated.length !== 1) throw Errors.preconditionFailed({ expectedRevision: callerState.revision });

      if (callerState.draft) {
        await tx.delete(assistantDrafts).where(and(
          eq(assistantDrafts.id, callerState.draft.id),
          eq(assistantDrafts.orgId, orgId),
          eq(assistantDrafts.assistantId, assistantId),
          eq(assistantDrafts.userId, userId),
        ));
      }

      await this.appendEvents(tx, context, orgId, "assistant.version.restored", assistantId, {
        restoredFromVersionId: sourceVersion.id,
        restoredFromVersionNumber: sourceVersion.versionNumber,
        restoredFromLabel: sourceVersion.label,
        newVersionId,
        newVersionNumber,
        newLabel,
        ...(callerState.draft ? { discardedDraftId: callerState.draft.id } : {}),
        revision: nextRevision,
      });
      await this.appendEvents(tx, context, orgId, "assistant.version.published", assistantId, {
        versionId: newVersionId,
        versionNumber: newVersionNumber,
        label: newLabel,
        previousPublishedVersionId: assistant.publishedVersionId,
        restoredFromVersionId: sourceVersion.id,
        revision: nextRevision,
      });
    });
    return this.assistantsService.get(orgId, assistantId, context.principal);
  }

  private async buildEffectiveSnapshot(
    tx: any,
    orgId: string,
    assistant: AssistantRow,
    userId?: string,
  ): Promise<{ snapshot: AssistantVersionSnapshot; state: EffectiveAssistantState }> {
    let draft: AssistantDraftRow | null = null;
    if (userId) {
      const [row] = await tx.select().from(assistantDrafts)
        .where(and(
          eq(assistantDrafts.orgId, orgId),
          eq(assistantDrafts.assistantId, assistant.id),
          eq(assistantDrafts.userId, userId),
        )).limit(1).for("update");
      draft = row ?? null;
    }

    const [toolRows, fileRows] = draft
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
          .where(and(eq(assistantInlineTools.orgId, orgId), eq(assistantInlineTools.assistantId, assistant.id)))
          .orderBy(asc(assistantInlineTools.position), asc(assistantInlineTools.id)),
        tx.select().from(assistantFiles)
          .where(and(eq(assistantFiles.orgId, orgId), eq(assistantFiles.assistantId, assistant.id)))
          .orderBy(asc(assistantFiles.position), asc(assistantFiles.fileId)),
      ]);

    const reusableToolRows = draft?.toolBindingsInitialized
      ? await tx.select().from(assistantDraftToolBindings)
        .where(and(eq(assistantDraftToolBindings.orgId, orgId), eq(assistantDraftToolBindings.draftId, draft.id)))
        .orderBy(asc(assistantDraftToolBindings.position), asc(assistantDraftToolBindings.toolId))
      : await tx.select().from(assistantToolBindings)
        .where(and(eq(assistantToolBindings.orgId, orgId), eq(assistantToolBindings.assistantId, assistant.id)))
        .orderBy(asc(assistantToolBindings.position), asc(assistantToolBindings.toolId));

    /**
     * The structured-output plan, read from the same place the effective configuration comes
     * from: the caller's draft when it has taken ownership of the selection, otherwise the
     * shared live state. Identical in shape to how reusable Tool selections are read above,
     * because it is the same kind of relationship.
     */
    const structuredOutputRows = draft?.structuredOutputBindingsInitialized
      ? await tx.select().from(assistantDraftStructuredOutputBindings)
        .where(and(
          eq(assistantDraftStructuredOutputBindings.orgId, orgId),
          eq(assistantDraftStructuredOutputBindings.draftId, draft.id),
        ))
        .orderBy(asc(assistantDraftStructuredOutputBindings.position), asc(assistantDraftStructuredOutputBindings.structuredOutputId))
      : await tx.select().from(assistantStructuredOutputBindings)
        .where(and(
          eq(assistantStructuredOutputBindings.orgId, orgId),
          eq(assistantStructuredOutputBindings.assistantId, assistant.id),
        ))
        .orderBy(asc(assistantStructuredOutputBindings.position), asc(assistantStructuredOutputBindings.structuredOutputId));

    const state: EffectiveAssistantState = {
      revision: draft?.revision ?? assistant.revision,
      draft,
      name: draft?.name ?? assistant.name,
      transcriber: draft?.transcriber ?? assistant.transcriber,
      model: draft?.model ?? assistant.model,
      voice: draft?.voice ?? assistant.voice,
      analysis: draft?.analysis ?? assistant.analysis,
      advanced: draft?.advanced ?? assistant.advanced,
      runtimeServer: draft?.runtimeServer ?? assistant.runtimeServer,
      runtimeServerCredentialId: draft
        ? draft.runtimeServerCredentialId
        : assistant.runtimeServerCredentialId,
      tools: toolRows.map((tool: any) => ({
        type: tool.type,
        name: tool.name,
        description: tool.description,
        enabled: tool.enabled,
        ...(tool.functionName ? { functionName: tool.functionName } : {}),
        ...(tool.destNumber ? { destNumber: tool.destNumber } : {}),
        ...(tool.parameters ? { parameters: tool.parameters } : {}),
      })),
      toolIds: toolRows.map((tool: any) => tool.id),
      files: fileRows.map((file: any) => ({ id: file.fileId, name: file.nameSnapshot, size: file.sizeSnapshot })),
      reusableTools: reusableToolRows.map((binding: any) => ({
        toolId: binding.toolId,
        versionMode: binding.versionMode,
        toolVersionId: binding.toolVersionId,
      })),
      artifactPlan: {
        structuredOutputIds: structuredOutputRows.map((binding: any) => binding.structuredOutputId),
        structuredOutputs: (draft?.artifactPlanStructuredOutputs ?? assistant.artifactPlanStructuredOutputs ?? []) as Record<string, unknown>[],
      },
      secretMode: draft?.serverUrlSecretMode ?? "inherit",
    };

    const snapshot = AssistantVersionSnapshotSchema.parse({
      schemaVersion: 3,
      name: state.name,
      transcriber: state.transcriber,
      model: state.model,
      voice: state.voice,
      tools: state.tools,
      analysis: state.analysis,
      advanced: state.advanced,
      // Publishing freezes the effective Runtime Server configuration. A later draft edit
      // cannot reach back and change what a Call pinned to this version resolves.
      runtimeServer: toRuntimeServerSnapshot(state.runtimeServer, state.runtimeServerCredentialId),
      files: state.files,
      reusableTools: state.reusableTools,
      /**
       * Frozen explicitly, INCLUDING when it is empty.
       *
       * An empty plan is a statement -- "this version runs no structured outputs" -- and it is
       * the statement a draft makes when somebody detaches the last one. Omitting it would make
       * detaching indistinguishable from saying nothing, and publishing would preserve the old
       * attachment instead of removing it.
       */
      artifactPlan: state.artifactPlan,
    });
    return { snapshot, state };
  }

  private async materializeState(
    tx: any,
    orgId: string,
    assistant: AssistantRow,
    state: EffectiveAssistantState,
    snapshot: AssistantVersionSnapshot,
    now: Date,
  ): Promise<void> {
    await tx.delete(assistantInlineTools).where(and(
      eq(assistantInlineTools.orgId, orgId),
      eq(assistantInlineTools.assistantId, assistant.id),
    ));
    if (snapshot.tools.length) {
      await tx.insert(assistantInlineTools).values(snapshot.tools.map((tool, position) => ({
        id: state.toolIds[position] ?? newId("tool"),
        orgId,
        assistantId: assistant.id,
        type: tool.type,
        name: tool.name,
        description: tool.description,
        enabled: tool.enabled,
        functionName: tool.functionName ?? null,
        destNumber: tool.destNumber ?? null,
        parameters: tool.parameters ?? null,
        position,
        createdAt: now,
        updatedAt: now,
      })));
    }

    await tx.delete(assistantFiles).where(and(
      eq(assistantFiles.orgId, orgId),
      eq(assistantFiles.assistantId, assistant.id),
    ));
    if (snapshot.files.length) {
      await tx.insert(assistantFiles).values(snapshot.files.map((file, position) => ({
        assistantId: assistant.id,
        fileId: file.id,
        orgId,
        nameSnapshot: file.name,
        sizeSnapshot: file.size,
        position,
        createdAt: now,
        updatedAt: now,
      })));
    }

    // V1 snapshots predate reusable Tool version selection and therefore preserve the currently
    // materialized bindings. V2 and later own this dimension and replace it atomically.
    if (snapshot.schemaVersion !== 1) {
      await this.toolBindings.assertDependenciesTx(tx, orgId, snapshot.reusableTools);
      await tx.delete(assistantToolBindings).where(and(
        eq(assistantToolBindings.orgId, orgId),
        eq(assistantToolBindings.assistantId, assistant.id),
      ));
      if (snapshot.reusableTools.length) {
        await tx.insert(assistantToolBindings).values(snapshot.reusableTools.map((binding, position) => ({
          orgId,
          assistantId: assistant.id,
          toolId: binding.toolId,
          versionMode: binding.versionMode,
          toolVersionId: binding.toolVersionId,
          position,
          createdAt: now,
          updatedAt: now,
        })));
      }
    }

    /**
     * The structured-output plan.
     *
     * V3 owns it and replaces it atomically -- saved attachments as rows, inline definitions
     * on the Assistant itself. Older snapshots never described it, so publishing or restoring
     * one PRESERVES whatever is currently attached rather than silently detaching every
     * structured output an organization configured after those versions were published.
     */
    if (snapshot.schemaVersion === 3) {
      const plan = snapshot.artifactPlan;
      await this.structuredOutputBindings.assertOutputsExistTx(tx, orgId, plan.structuredOutputIds, "artifactPlan.structuredOutputIds");
      await this.structuredOutputBindings.replaceSharedSelectionTx(
        tx, orgId, assistant.id, plan.structuredOutputIds, now,
      );
      await tx.update(assistants)
        .set({ artifactPlanStructuredOutputs: plan.structuredOutputs, updatedAt: now })
        .where(and(eq(assistants.orgId, orgId), eq(assistants.id, assistant.id)));
    }
  }

  /**
   * Move a draft's pending Runtime Server header values into the Assistant's own header
   * table at publish.
   *
   * Re-encrypted under the Assistant's AAD rather than copied as ciphertext: the additional
   * authenticated data binds a record to the row that owns it, so moving bytes between
   * scopes without re-encrypting would produce a record that cannot be authenticated where
   * it now lives.
   *
   * Values are deliberately NOT written into the version snapshot. Secret material stays
   * current-config so rotation and revocation take effect immediately, including for a Call
   * pinned to an older Assistant version.
   */
  private async materializeDraftHeaderValues(
    tx: any,
    orgId: string,
    assistantId: string,
    draftId: string,
    now: Date,
  ): Promise<void> {
    const rows = await tx.select().from(assistantDraftRuntimeServerHeaders)
      .where(and(
        eq(assistantDraftRuntimeServerHeaders.orgId, orgId),
        eq(assistantDraftRuntimeServerHeaders.draftId, draftId),
      ))
      .orderBy(asc(assistantDraftRuntimeServerHeaders.position));

    await tx.delete(assistantRuntimeServerHeaders).where(and(
      eq(assistantRuntimeServerHeaders.orgId, orgId),
      eq(assistantRuntimeServerHeaders.assistantId, assistantId),
    ));
    if (!rows.length) return;

    await tx.insert(assistantRuntimeServerHeaders).values(rows.map((row: any, position: number) => {
      const plaintext = this.encryption.decrypt({
        ciphertext: row.valueCiphertext, iv: row.valueIv, tag: row.valueTag, keyVersion: row.keyVersion,
      }, assistantDraftSecretAad(orgId, assistantId, draftId));
      const encrypted = this.encryption.encrypt(plaintext, assistantSecretAad(orgId, assistantId));
      return {
        assistantId,
        orgId,
        name: row.name,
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

  /**
   * True when publishing this draft would leave the live Runtime Server header values exactly
   * as they already are.
   *
   * Version snapshots record `headerNames` only, so header VALUES are invisible to snapshot
   * byte equality. Publishing is what applies them -- `materializeDraftHeaderValues` replaces
   * the live rows wholesale with the draft's -- so a no-op decided on bytes alone would consume
   * the draft that carried a value-only rotation and drop it. A draft holding NO header rows
   * against a live Assistant that has some is therefore a change too: materializing it would
   * delete them.
   *
   * Compared as decrypted plaintext because the two sides are sealed under different AADs with
   * fresh IVs, so equal values never produce equal ciphertext. Residual exposure is the boolean
   * itself: a member who can write a draft but not read header values learns whether a guessed
   * value matches the stored one. Closing that would take draft-side provenance (recording that
   * the caller submitted a new value) rather than comparing secrets, and exact-guessing a header
   * value is a far weaker primitive than the write access such a member already holds.
   */
  private async draftHeaderValuesMatchLive(
    tx: any,
    orgId: string,
    assistantId: string,
    draft: AssistantDraftRow | null,
  ): Promise<boolean> {
    if (!draft) return true;

    const [draftRows, liveRows] = await Promise.all([
      tx.select().from(assistantDraftRuntimeServerHeaders).where(and(
        eq(assistantDraftRuntimeServerHeaders.orgId, orgId),
        eq(assistantDraftRuntimeServerHeaders.draftId, draft.id),
      )).orderBy(asc(assistantDraftRuntimeServerHeaders.position)),
      tx.select().from(assistantRuntimeServerHeaders).where(and(
        eq(assistantRuntimeServerHeaders.orgId, orgId),
        eq(assistantRuntimeServerHeaders.assistantId, assistantId),
      )).orderBy(asc(assistantRuntimeServerHeaders.position)),
    ]);
    if (draftRows.length !== liveRows.length) return false;

    return draftRows.every((draftRow: any, index: number) => {
      const liveRow: any = liveRows[index];
      if (draftRow.name !== liveRow.name) return false;
      const draftValue = this.encryption.decrypt({
        ciphertext: draftRow.valueCiphertext, iv: draftRow.valueIv, tag: draftRow.valueTag, keyVersion: draftRow.keyVersion,
      }, assistantDraftSecretAad(orgId, assistantId, draft.id));
      const liveValue = this.encryption.decrypt({
        ciphertext: liveRow.valueCiphertext, iv: liveRow.valueIv, tag: liveRow.valueTag, keyVersion: liveRow.keyVersion,
      }, assistantSecretAad(orgId, assistantId));
      return constantTimeEqual(draftValue, liveValue);
    });
  }

  private async materializeDraftSecret(
    tx: any,
    orgId: string,
    assistantId: string,
    state: EffectiveAssistantState,
    now: Date,
  ): Promise<void> {
    if (!state.draft) return;

    // Header values are independent of the signing-secret mode: a draft can change headers
    // without touching the signing secret, and "clear" refers to the signing secret alone.
    // Handling them before the early return below is what stops a header edit from being
    // silently dropped at publish whenever the signing secret was left untouched.
    await this.materializeDraftHeaderValues(tx, orgId, assistantId, state.draft.id, now);

    if (state.secretMode === "inherit") return;
    if (state.secretMode === "clear") {
      // Header values live in their own table and are untouched by clearing the signing
      // secret, so the original delete semantics are preserved exactly.
      await tx.delete(assistantSecrets).where(and(eq(assistantSecrets.orgId, orgId), eq(assistantSecrets.assistantId, assistantId)));
      return;
    }

    const [secret] = await tx.select().from(assistantDraftSecrets)
      .where(and(eq(assistantDraftSecrets.orgId, orgId), eq(assistantDraftSecrets.draftId, state.draft.id)))
      .limit(1).for("update");
    if (!secret) {
      throw new ApiError(500, "ASSISTANT_DRAFT_SECRET_MISSING", "Assistant draft secret mode is replace but ciphertext is missing.", {
        assistantId,
        draftId: state.draft.id,
      });
    }
    const plaintext = this.encryption.decrypt({
      ciphertext: secret.serverUrlSecretCiphertext,
      iv: secret.serverUrlSecretIv,
      tag: secret.serverUrlSecretTag,
      keyVersion: secret.keyVersion,
    }, assistantDraftSecretAad(orgId, assistantId, state.draft.id));
    const encrypted = this.encryption.encrypt(plaintext, assistantSecretAad(orgId, assistantId));
    await tx.insert(assistantSecrets).values({
      assistantId,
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

  private async getAssistantPointer(orgId: string, assistantId: string): Promise<{ publishedVersionId: string | null }> {
    const [row] = await this.database.db.select({ publishedVersionId: assistants.publishedVersionId }).from(assistants)
      .where(and(eq(assistants.id, assistantId), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
      .limit(1);
    if (!row) throw Errors.notFound("assistant");
    return row;
  }

  private async assertAssistant(tx: any, orgId: string, assistantId: string): Promise<void> {
    const [row] = await tx.select({ id: assistants.id }).from(assistants)
      .where(and(eq(assistants.id, assistantId), eq(assistants.orgId, orgId), isNull(assistants.deletedAt)))
      .limit(1);
    if (!row) throw Errors.notFound("assistant");
  }

  private async getVersionRow(
    db: any,
    orgId: string,
    assistantId: string,
    versionId: string,
    lock = false,
  ): Promise<VersionRow> {
    let query = db.select().from(assistantVersions).where(and(
      eq(assistantVersions.id, versionId),
      eq(assistantVersions.orgId, orgId),
      eq(assistantVersions.assistantId, assistantId),
    )).limit(1);
    if (lock) query = query.for("update");
    const [row] = await query;
    if (!row) throw Errors.notFound("assistant_version");
    return row as VersionRow;
  }

  private async appendEvents(
    tx: any,
    context: WriteContext,
    orgId: string,
    eventType: AssistantScopedEventType,
    assistantId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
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
      metadata,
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
