import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { lockTextKeys, toolVersionOrderKey } from "../../common/db/advisory-lock.js";
import {
  assistants,
  auditEvents,
  organizationCredentials,
  toolDraftHttpHeaders,
  toolDrafts,
  toolHttpHeaders,
  tools,
  toolVersionHttpHeaders,
  toolVersions,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { canonicalJson } from "../../common/security/canonical-json.js";
import { sha256Hex } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import {
  ToolDocumentSchema,
  type HttpHeaderInput,
  type ToolDocument,
} from "./tool.schemas.js";
import {
  publishValidation,
  stabilizeDocumentIds,
  storedConfiguration,
  toolDraftHeaderAad,
  toolHeaderAad,
} from "./tool.service.js";
import {
  ToolVersionSnapshotSchema,
  type PatchToolVersionInput,
  type PublishToolVersionInput,
  type ToolVersionSnapshot,
} from "./tool-version.schemas.js";
import type { ToolRuntimeVersion, ToolVersionDetail, ToolVersionSummary } from "./tool-version.types.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import type { OrganizationScopedEventType } from "../../common/events/event-catalog.js";

type WriteContext = { principal: Principal; requestId?: string };
type ToolRow = typeof tools.$inferSelect;
type ActiveHeaderRow = typeof toolHttpHeaders.$inferSelect;
type DraftRow = typeof toolDrafts.$inferSelect;
type DraftHeaderRow = typeof toolDraftHttpHeaders.$inferSelect;
type VersionRow = typeof toolVersions.$inferSelect;
type VersionHeaderRow = typeof toolVersionHttpHeaders.$inferSelect;


type EffectiveToolState = {
  revision: number;
  name: string;
  description: string;
  async: boolean;
  strict: boolean;
  credentialId: string | null;
  document: ToolDocument;
  draft: DraftRow | null;
};

type PreparedVersionHeader = {
  row: typeof toolVersionHttpHeaders.$inferInsert;
  snapshot: { name: string; encryptedValueHash: string };
};

function actor(context: WriteContext): { actorType: "user" | "api_key"; actorId: string } {
  return {
    actorType: context.principal.authType === "session" ? "user" : "api_key",
    actorId: context.principal.actorId,
  };
}

function stripEditorIds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripEditorIds);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "id")
      .map(([key, child]) => [key, stripEditorIds(child)]),
  );
}

function snapshotHash(snapshot: ToolVersionSnapshot): string {
  return sha256Hex(canonicalJson(snapshot));
}

function encryptedEnvelopeHash(value: {
  ciphertext: string;
  iv: string;
  tag: string;
  keyVersion: number;
}): string {
  return sha256Hex(canonicalJson({
    ciphertext: value.ciphertext,
    iv: value.iv,
    tag: value.tag,
    keyVersion: value.keyVersion,
  }));
}

function toolVersionHeaderAad(orgId: string, toolId: string, versionId: string, headerId: string): string {
  return `acalys:tool-version-header:${orgId}:${toolId}:${versionId}:${headerId}:value`;
}

function toSummary(row: VersionRow, currentPublishedVersionId: string | null): ToolVersionSummary {
  return {
    id: row.id,
    toolId: row.toolId,
    versionNumber: row.versionNumber,
    label: row.label,
    name: row.name,
    description: row.description,
    sourceRevision: row.sourceRevision,
    snapshotHash: row.snapshotHash,
    publishedAt: row.publishedAt.toISOString(),
    current: row.id === currentPublishedVersionId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function verifySnapshot(row: VersionRow): ToolVersionSnapshot {
  let snapshot: ToolVersionSnapshot;
  try {
    snapshot = ToolVersionSnapshotSchema.parse(row.snapshot);
  } catch (cause) {
    throw new ApiError(500, "TOOL_VERSION_SNAPSHOT_INVALID", "Stored tool version snapshot is invalid.", {
      versionId: row.id,
      cause: cause instanceof Error ? cause.message : "schema validation failed",
    });
  }
  if (snapshotHash(snapshot) !== row.snapshotHash) {
    throw new ApiError(500, "TOOL_VERSION_INTEGRITY_FAILED", "Stored tool version failed its integrity check.", {
      versionId: row.id,
    });
  }
  return snapshot;
}

function semanticComparable(input: {
  name: string;
  apiType: string;
  description: string;
  async: boolean;
  strict: boolean;
  credentialId: string | null;
  document: ToolDocument;
}) {
  const headerValues = input.document.fn.headers.map((header) => ({ name: header.name, value: header.value }));
  const secretFree = storedConfiguration(input.document);
  return {
    name: input.name,
    apiType: input.apiType,
    description: input.description,
    async: input.async,
    strict: input.strict,
    credentialId: input.credentialId,
    document: stripEditorIds(secretFree),
    headers: headerValues,
  };
}

@Injectable()
export class ToolVersionService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
  ) {}

  async list(orgId: string, toolId: string): Promise<ToolVersionSummary[]> {
    const parent = await this.getToolPointer(orgId, toolId);
    const rows = await this.database.db.select().from(toolVersions)
      .where(and(eq(toolVersions.orgId, orgId), eq(toolVersions.toolId, toolId)))
      .orderBy(desc(toolVersions.versionNumber));
    return rows.map((row) => toSummary(row, parent.publishedVersionId));
  }

  async get(orgId: string, toolId: string, versionId: string): Promise<ToolVersionDetail> {
    const parent = await this.getToolPointer(orgId, toolId);
    const row = await this.getVersionRow(this.database.db, orgId, toolId, versionId);
    const snapshot = verifySnapshot(row);
    const headers = await this.getVersionHeaderRows(this.database.db, orgId, toolId, versionId);
    // Verify both the encrypted-envelope fingerprints and AES-GCM authentication tags.
    this.verifyAndDecryptVersionHeaders(row, snapshot, headers);
    return {
      ...toSummary(row, parent.publishedVersionId),
      snapshotSchemaVersion: row.snapshotSchemaVersion,
      snapshot,
    };
  }

  /**
   * Resolve all reusable Tool selections for one runtime configuration. Active Tool rows are
   * locked together in deterministic id order before any `latest` pointer is read so a call
   * cannot assemble a mixed configuration while Tools are concurrently published or deleted.
   *
   * Internal-only: returned documents contain plaintext decrypted HTTP headers. Never serialize
   * this result through a controller, audit event, outbox event, or application log.
   */
  async resolveRuntimeSelectionsTx(
    tx: any,
    orgId: string,
    selections: readonly { toolId: string; versionMode: "latest" | "pinned"; toolVersionId: string | null }[],
  ): Promise<ToolRuntimeVersion[]> {
    if (!selections.length) return [];

    const uniqueToolIds = [...new Set(selections.map((selection) => selection.toolId))].sort();
    if (uniqueToolIds.length !== selections.length) {
      throw new ApiError(500, "ASSISTANT_TOOL_BINDING_INVALID", "Assistant runtime configuration contains duplicate reusable Tool bindings.");
    }

    const toolRows = await tx.select({
      id: tools.id,
      apiType: tools.apiType,
      publishedVersionId: tools.publishedVersionId,
    }).from(tools).where(and(
      eq(tools.orgId, orgId),
      inArray(tools.id, uniqueToolIds),
      isNull(tools.deletedAt),
    )).orderBy(asc(tools.id)).for("share");

    const byToolId = new Map<string, any>(toolRows.map((tool: any) => [tool.id, tool]));
    for (const toolId of uniqueToolIds) {
      if (!byToolId.has(toolId)) throw Errors.notFound("tool");
    }

    const results: ToolRuntimeVersion[] = [];
    for (const selection of selections) {
      const tool: any = byToolId.get(selection.toolId)!;
      let versionId: string;
      if (selection.versionMode === "latest") {
        if (selection.toolVersionId !== null) {
          throw new ApiError(500, "ASSISTANT_TOOL_BINDING_INVALID", "Latest Tool binding unexpectedly contains a pinned version id.", {
            toolId: selection.toolId,
            toolVersionId: selection.toolVersionId,
          });
        }
        if (!tool.publishedVersionId) {
          throw Errors.conflict("TOOL_NOT_PUBLISHED", "The Assistant references a Tool with no published version.", { toolId: selection.toolId });
        }
        versionId = tool.publishedVersionId;
      } else {
        if (!selection.toolVersionId) {
          throw new ApiError(500, "ASSISTANT_TOOL_BINDING_INVALID", "Pinned Tool binding is missing its version id.", { toolId: selection.toolId });
        }
        versionId = selection.toolVersionId;
      }

      const version = await this.getVersionRow(tx, orgId, selection.toolId, versionId);
      const snapshot = verifySnapshot(version);
      if (snapshot.apiType !== tool.apiType) {
        throw new ApiError(500, "TOOL_VERSION_INTEGRITY_FAILED", "Stored Tool version API type does not match its Tool.", {
          toolId: selection.toolId,
          versionId,
        });
      }

      const encryptedHeaders = await this.getVersionHeaderRows(tx, orgId, selection.toolId, versionId);
      const headers = this.verifyAndDecryptVersionHeaders(version, snapshot, encryptedHeaders);
      await this.assertCredentialActive(tx, orgId, snapshot.credentialId, true);

      const document = ToolDocumentSchema.parse({
        ...snapshot.document,
        fn: {
          ...snapshot.document.fn,
          credential: snapshot.credentialId ?? "none",
          headers,
        },
      });
      await this.assertAssistantReferences(tx, orgId, document, true);

      results.push({
        toolId: selection.toolId,
        versionId: version.id,
        versionNumber: version.versionNumber,
        versionLabel: version.label,
        name: snapshot.name,
        description: snapshot.description,
        apiType: snapshot.apiType,
        async: snapshot.async,
        strict: snapshot.strict,
        credentialId: snapshot.credentialId,
        document,
      });
    }
    return results;
  }

  async updateMetadata(
    orgId: string,
    toolId: string,
    versionId: string,
    input: PatchToolVersionInput,
    context: WriteContext,
  ): Promise<ToolVersionDetail> {
    await this.database.db.transaction(async (tx) => {
      await this.assertTool(tx, orgId, toolId);
      const version = await this.getVersionRow(tx, orgId, toolId, versionId, true);
      const nextName = input.name ?? version.name;
      const nextDescription = input.description ?? version.description;
      if (nextName === version.name && nextDescription === version.description) return;
      await tx.update(toolVersions).set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        updatedAt: new Date(),
      }).where(and(
        eq(toolVersions.id, versionId),
        eq(toolVersions.orgId, orgId),
        eq(toolVersions.toolId, toolId),
      ));
      await this.appendEvents(tx, context, orgId, "tool.version.metadata.updated", toolId, {
        versionId,
        changedFields: Object.keys(input),
      });
    });
    return this.get(orgId, toolId, versionId);
  }

  /**
   * Publish the caller's isolated draft. The shared Tool row remains the currently
   * published/materialized state; only this user's draft is consumed. Other editors'
   * drafts survive and remain independently publishable.
   *
   * Legacy/shared mutable rows are still understood for migrations and future API-key
   * compatibility, but dashboard session writes never create them anymore.
   */
  async publishCurrentDraft(
    orgId: string,
    toolId: string,
    input: PublishToolVersionInput,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<{ versionId: string; revision: number; createdVersion: boolean }> {
    let selectedVersionId = "";
    let resultRevision = 0;
    let createdVersion = false;

    await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [toolVersionOrderKey(orgId, toolId)]);
      const tool = await this.getToolRow(tx, orgId, toolId, true);
      const state = await this.buildEffectiveState(tx, orgId, tool, context.principal.userId, true);
      if (expectedRevision !== undefined && state.revision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: state.revision });
      }

      // Once a Tool has a published version, no caller draft means there is nothing to publish.
      if (!state.draft && !tool.draft && tool.publishedVersionId) {
        const current = await this.getVersionRow(tx, orgId, toolId, tool.publishedVersionId);
        verifySnapshot(current);
        selectedVersionId = current.id;
        resultRevision = tool.revision;
        return;
      }

      const entityForValidation = this.entityForValidation(tool, state);
      const issues = publishValidation(entityForValidation);
      if (Object.keys(issues).length > 0) throw Errors.validation(issues);
      await this.assertCredentialActive(tx, orgId, state.credentialId);
      await this.assertAssistantReferences(tx, orgId, state.document);

      const [counter] = await tx.select({ maxVersion: sql<number>`coalesce(max(${toolVersions.versionNumber}), 0)::int` })
        .from(toolVersions)
        .where(and(eq(toolVersions.orgId, orgId), eq(toolVersions.toolId, toolId)));
      const versionNumber = (counter?.maxVersion ?? 0) + 1;
      const label = `v${versionNumber}`;
      const versionId = newId("toolVersion");
      const now = new Date();
      const who = actor(context);
      const preparedHeaders = this.prepareVersionHeaders(orgId, toolId, versionId, state.document.fn.headers, now);
      const snapshot = this.buildSnapshot(tool.apiType, state, preparedHeaders.map((header) => header.snapshot));
      const hash = snapshotHash(snapshot);

      await tx.insert(toolVersions).values({
        id: versionId,
        orgId,
        toolId,
        versionNumber,
        label,
        name: input.name ?? (versionNumber === 1 ? "Initial version" : `Version ${versionNumber}`),
        description: input.description ?? "",
        sourceRevision: state.revision,
        snapshotSchemaVersion: snapshot.schemaVersion,
        snapshot,
        snapshotHash: hash,
        createdByUserId: context.principal.userId ?? null,
        publishedByActorType: who.actorType,
        publishedByActorId: who.actorId,
        publishedAt: now,
        createdAt: now,
        updatedAt: now,
      });
      if (preparedHeaders.length) {
        await tx.insert(toolVersionHttpHeaders).values(preparedHeaders.map((header) => header.row));
      }

      // Parent revision tracks shared publication state. It must remain monotonic even if
      // this user's draft revision was based on an older published version.
      const nextRevision = Math.max(tool.revision, state.revision) + 1;
      const updated = await tx.update(tools).set({
        name: state.name,
        description: state.description,
        async: state.async,
        strict: state.strict,
        credentialId: state.credentialId,
        configuration: storedConfiguration(state.document) as unknown as Record<string, unknown>,
        publishedVersionId: versionId,
        publishedAt: now,
        version: label,
        draft: false,
        revision: nextRevision,
        updatedAt: now,
      }).where(and(
        eq(tools.id, toolId),
        eq(tools.orgId, orgId),
        eq(tools.revision, tool.revision),
        isNull(tools.deletedAt),
      )).returning({ revision: tools.revision });
      if (updated.length !== 1) throw Errors.preconditionFailed({ expectedRevision: tool.revision });

      await this.replaceActiveHeaders(tx, orgId, toolId, state.document.fn.headers, now);
      if (state.draft) {
        // Draft HTTP headers cascade with the row. Delete only the publishing user's draft.
        await tx.delete(toolDrafts).where(and(
          eq(toolDrafts.id, state.draft.id),
          eq(toolDrafts.orgId, orgId),
          eq(toolDrafts.toolId, toolId),
          eq(toolDrafts.userId, state.draft.userId),
        ));
      }

      await this.appendEvents(tx, context, orgId, "tool.version.published", toolId, {
        versionId,
        versionNumber,
        label,
        sourceRevision: state.revision,
        snapshotHash: hash,
        previousPublishedVersionId: tool.publishedVersionId,
        revision: nextRevision,
        consumedDraftId: state.draft?.id ?? null,
      });
      selectedVersionId = versionId;
      resultRevision = nextRevision;
      createdVersion = true;
    });

    return { versionId: selectedVersionId, revision: resultRevision, createdVersion };
  }

  /**
   * Current Vapi-compatible Tool restore semantics: restore loads an immutable historical
   * version into this signed-in user's draft. It does NOT move the shared published pointer.
   * A later Publish creates the next immutable current version.
   */
  async restore(
    orgId: string,
    toolId: string,
    versionId: string,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<{ revision: number; changed: boolean }> {
    let resultRevision = 0;
    let changed = false;
    await this.database.db.transaction(async (tx) => {
      const tool = await this.getToolRow(tx, orgId, toolId, true);
      const current = await this.buildEffectiveState(tx, orgId, tool, context.principal.userId, true);
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: current.revision });
      }

      const version = await this.getVersionRow(tx, orgId, toolId, versionId);
      const snapshot = verifySnapshot(version);
      if (snapshot.apiType !== tool.apiType) {
        throw new ApiError(500, "TOOL_VERSION_TYPE_MISMATCH", "Stored tool version type does not match its parent tool.", { versionId });
      }
      const versionHeaders = await this.getVersionHeaderRows(tx, orgId, toolId, versionId);
      const restoredHeaders = this.verifyAndDecryptVersionHeaders(version, snapshot, versionHeaders);
      await this.assertCredentialActive(tx, orgId, snapshot.credentialId, true);

      const restoredWithoutIds = ToolDocumentSchema.parse({
        ...snapshot.document,
        fn: {
          ...snapshot.document.fn,
          credential: snapshot.credentialId ?? "none",
          headers: restoredHeaders.map((header) => ({ name: header.name, value: header.value })),
        },
      });
      await this.assertAssistantReferences(tx, orgId, restoredWithoutIds, true);

      const currentComparable = semanticComparable({
        name: current.name,
        apiType: tool.apiType,
        description: current.description,
        async: current.async,
        strict: current.strict,
        credentialId: current.credentialId,
        document: current.document,
      });
      const targetComparable = semanticComparable({
        name: snapshot.name,
        apiType: snapshot.apiType,
        description: snapshot.description,
        async: snapshot.async,
        strict: snapshot.strict,
        credentialId: snapshot.credentialId,
        document: restoredWithoutIds,
      });
      if (canonicalJson(currentComparable) === canonicalJson(targetComparable)) {
        resultRevision = current.revision;
        return;
      }

      const restoredDocument = stabilizeDocumentIds(restoredWithoutIds);
      const now = new Date();
      const nextRevision = current.revision + 1;
      const userId = context.principal.userId;

      if (userId) {
        let draftId = current.draft?.id;
        if (current.draft) {
          const updated = await tx.update(toolDrafts).set({
            basedOnVersionId: tool.publishedVersionId,
            revision: nextRevision,
            name: snapshot.name,
            description: snapshot.description,
            async: snapshot.async,
            strict: snapshot.strict,
            credentialId: snapshot.credentialId,
            configuration: storedConfiguration(restoredDocument) as unknown as Record<string, unknown>,
            updatedAt: now,
          }).where(and(eq(toolDrafts.id, current.draft.id), eq(toolDrafts.revision, current.draft.revision)))
            .returning({ id: toolDrafts.id });
          if (updated.length !== 1) throw Errors.preconditionFailed({ expectedRevision: current.draft.revision });
        } else {
          draftId = newId("toolDraft");
          await tx.insert(toolDrafts).values({
            id: draftId,
            orgId,
            toolId,
            userId,
            basedOnVersionId: tool.publishedVersionId,
            revision: nextRevision,
            name: snapshot.name,
            description: snapshot.description,
            async: snapshot.async,
            strict: snapshot.strict,
            credentialId: snapshot.credentialId,
            configuration: storedConfiguration(restoredDocument) as unknown as Record<string, unknown>,
            createdAt: now,
            updatedAt: now,
          });
        }
        if (!draftId) throw new ApiError(500, "TOOL_DRAFT_ID_MISSING", "Tool restore could not establish a user draft.");
        await this.replaceDraftHeaders(tx, orgId, toolId, draftId, restoredDocument.fn.headers, now);
      } else {
        // Compatibility path for non-session callers. Dashboard restore always takes the branch above.
        const updated = await tx.update(tools).set({
          name: snapshot.name,
          description: snapshot.description,
          async: snapshot.async,
          strict: snapshot.strict,
          credentialId: snapshot.credentialId,
          configuration: storedConfiguration(restoredDocument) as unknown as Record<string, unknown>,
          draft: true,
          revision: nextRevision,
          updatedAt: now,
        }).where(and(
          eq(tools.id, toolId),
          eq(tools.orgId, orgId),
          eq(tools.revision, tool.revision),
          isNull(tools.deletedAt),
        )).returning({ revision: tools.revision });
        if (updated.length !== 1) throw Errors.preconditionFailed({ expectedRevision: tool.revision });
        await this.replaceActiveHeaders(tx, orgId, toolId, restoredDocument.fn.headers, now);
      }

      await this.appendEvents(tx, context, orgId, "tool.version.restored_to_draft", toolId, {
        versionId,
        versionNumber: version.versionNumber,
        label: version.label,
        sourceRevision: version.sourceRevision,
        draftRevision: nextRevision,
        publishedVersionId: tool.publishedVersionId,
      });
      resultRevision = nextRevision;
      changed = true;
    });
    return { revision: resultRevision, changed };
  }

  private buildSnapshot(
    apiType: string,
    state: Pick<EffectiveToolState, "name" | "description" | "async" | "strict" | "credentialId" | "document">,
    headers: ToolVersionSnapshot["headers"],
  ): ToolVersionSnapshot {
    const secretFree = storedConfiguration(state.document);
    return ToolVersionSnapshotSchema.parse({
      schemaVersion: 1,
      name: state.name,
      apiType,
      description: state.description,
      async: state.async,
      strict: state.strict,
      credentialId: state.credentialId,
      document: stripEditorIds(secretFree),
      headers,
    });
  }

  private prepareVersionHeaders(
    orgId: string,
    toolId: string,
    versionId: string,
    headers: HttpHeaderInput[],
    now: Date,
  ): PreparedVersionHeader[] {
    return headers.map((header, position) => {
      const id = newId("toolVersionHeader");
      const encrypted = this.encryption.encrypt(header.value, toolVersionHeaderAad(orgId, toolId, versionId, id));
      const encryptedValueHash = encryptedEnvelopeHash(encrypted);
      return {
        row: {
          id,
          orgId,
          toolId,
          versionId,
          name: header.name,
          valueCiphertext: encrypted.ciphertext,
          valueIv: encrypted.iv,
          valueTag: encrypted.tag,
          keyVersion: encrypted.keyVersion,
          encryptedValueHash,
          position,
          createdAt: now,
        },
        snapshot: { name: header.name, encryptedValueHash },
      };
    });
  }

  private verifyAndDecryptVersionHeaders(
    version: VersionRow,
    snapshot: ToolVersionSnapshot,
    rows: VersionHeaderRow[],
  ): { name: string; value: string }[] {
    if (rows.length !== snapshot.headers.length) {
      throw new ApiError(500, "TOOL_VERSION_HEADER_INTEGRITY_FAILED", "Stored tool version header count does not match its snapshot.", { versionId: version.id });
    }
    return rows.map((row, position) => {
      const expected = snapshot.headers[position];
      if (!expected || row.position !== position || row.name !== expected.name) {
        throw new ApiError(500, "TOOL_VERSION_HEADER_INTEGRITY_FAILED", "Stored tool version header identity/order does not match its snapshot.", { versionId: version.id, position });
      }
      const actualEnvelopeHash = encryptedEnvelopeHash({
        ciphertext: row.valueCiphertext,
        iv: row.valueIv,
        tag: row.valueTag,
        keyVersion: row.keyVersion,
      });
      if (actualEnvelopeHash !== row.encryptedValueHash || actualEnvelopeHash !== expected.encryptedValueHash) {
        throw new ApiError(500, "TOOL_VERSION_HEADER_INTEGRITY_FAILED", "Stored tool version header failed its encrypted-envelope integrity check.", { versionId: version.id, position });
      }
      if (row.keyVersion !== 1) {
        throw new ApiError(500, "TOOL_VERSION_HEADER_KEY_VERSION_UNSUPPORTED", "Tool version header encryption key version is not supported.", { versionId: version.id, position });
      }
      try {
        return {
          name: row.name,
          value: this.encryption.decrypt({
            ciphertext: row.valueCiphertext,
            iv: row.valueIv,
            tag: row.valueTag,
            keyVersion: row.keyVersion,
          }, toolVersionHeaderAad(row.orgId, row.toolId, row.versionId, row.id)),
        };
      } catch (cause) {
        throw new ApiError(500, "TOOL_VERSION_HEADER_DECRYPTION_FAILED", "A historical tool header failed authenticated decryption.", {
          versionId: version.id,
          position,
          cause: cause instanceof Error ? cause.message : "decryption failed",
        });
      }
    });
  }

  private async buildActiveState(tx: any, orgId: string, tool: ToolRow): Promise<{ document: ToolDocument; headers: ActiveHeaderRow[] }> {
    const headers = await tx.select().from(toolHttpHeaders)
      .where(and(eq(toolHttpHeaders.orgId, orgId), eq(toolHttpHeaders.toolId, tool.id)))
      .orderBy(asc(toolHttpHeaders.position));
    const plaintext = headers.map((header: ActiveHeaderRow) => this.decryptActiveHeader(header));
    const base = ToolDocumentSchema.parse(tool.configuration);
    const document = ToolDocumentSchema.parse({
      ...base,
      fn: { ...base.fn, credential: tool.credentialId ?? "none", headers: plaintext },
    });
    return { document, headers };
  }

  private async buildEffectiveState(
    tx: any,
    orgId: string,
    tool: ToolRow,
    userId?: string,
    lockDraft = false,
  ): Promise<EffectiveToolState> {
    if (userId) {
      let query = tx.select().from(toolDrafts).where(and(
        eq(toolDrafts.orgId, orgId),
        eq(toolDrafts.toolId, tool.id),
        eq(toolDrafts.userId, userId),
      )).limit(1);
      if (lockDraft) query = query.for("update");
      const [draft] = await query;
      if (draft) {
        const headers = await tx.select().from(toolDraftHttpHeaders)
          .where(and(eq(toolDraftHttpHeaders.orgId, orgId), eq(toolDraftHttpHeaders.draftId, draft.id)))
          .orderBy(asc(toolDraftHttpHeaders.position));
        const plaintext = headers.map((header: DraftHeaderRow) => this.decryptDraftHeader(header));
        const base = ToolDocumentSchema.parse(draft.configuration);
        return {
          revision: draft.revision,
          name: draft.name,
          description: draft.description,
          async: draft.async,
          strict: draft.strict,
          credentialId: draft.credentialId,
          document: ToolDocumentSchema.parse({
            ...base,
            fn: { ...base.fn, credential: draft.credentialId ?? "none", headers: plaintext },
          }),
          draft,
        };
      }
    }

    const active = await this.buildActiveState(tx, orgId, tool);
    return {
      revision: tool.revision,
      name: tool.name,
      description: tool.description,
      async: tool.async,
      strict: tool.strict,
      credentialId: tool.credentialId,
      document: active.document,
      draft: null,
    };
  }

  private decryptDraftHeader(row: DraftHeaderRow): HttpHeaderInput & { id: string } {
    if (row.keyVersion !== 1) throw new ApiError(500, "TOOL_DRAFT_HEADER_KEY_VERSION_UNSUPPORTED", "Tool draft header encryption key version is not supported.");
    try {
      return {
        id: row.id,
        name: row.name,
        value: this.encryption.decrypt({
          ciphertext: row.valueCiphertext,
          iv: row.valueIv,
          tag: row.valueTag,
          keyVersion: row.keyVersion,
        }, toolDraftHeaderAad(row.orgId, row.toolId, row.draftId, row.id)),
      };
    } catch (cause) {
      throw new ApiError(500, "TOOL_DRAFT_HEADER_DECRYPTION_FAILED", "A tool draft header could not be decrypted.", {
        cause: cause instanceof Error ? cause.message : "decryption failed",
      });
    }
  }

  private decryptActiveHeader(row: ActiveHeaderRow): HttpHeaderInput & { id: string } {
    if (row.keyVersion !== 1) throw new ApiError(500, "TOOL_HEADER_KEY_VERSION_UNSUPPORTED", "Tool header encryption key version is not supported.");
    try {
      return {
        id: row.id,
        name: row.name,
        value: this.encryption.decrypt({
          ciphertext: row.valueCiphertext,
          iv: row.valueIv,
          tag: row.valueTag,
          keyVersion: row.keyVersion,
        }, toolHeaderAad(row.orgId, row.toolId, row.id)),
      };
    } catch (cause) {
      throw new ApiError(500, "TOOL_HEADER_DECRYPTION_FAILED", "A tool header could not be decrypted.", {
        cause: cause instanceof Error ? cause.message : "decryption failed",
      });
    }
  }

  private async replaceActiveHeaders(tx: any, orgId: string, toolId: string, headers: HttpHeaderInput[], now: Date): Promise<void> {
    await tx.delete(toolHttpHeaders).where(and(eq(toolHttpHeaders.orgId, orgId), eq(toolHttpHeaders.toolId, toolId)));
    if (!headers.length) return;
    await tx.insert(toolHttpHeaders).values(headers.map((header, position) => {
      const id = header.id ?? newId("toolPart");
      const encrypted = this.encryption.encrypt(header.value, toolHeaderAad(orgId, toolId, id));
      return {
        id,
        orgId,
        toolId,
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

  private entityForValidation(tool: ToolRow, state: EffectiveToolState): Record<string, unknown> {
    return {
      id: tool.id,
      name: state.name,
      apiType: tool.apiType,
      version: tool.version,
      draft: state.draft !== null || tool.draft,
      description: state.description,
      async: state.async,
      strict: state.strict,
      destinations: state.document.destinations,
      parameters: state.document.parameters,
      voicemail: state.document.voicemail,
      dtmf: state.document.dtmf,
      sms: state.document.sms,
      sip: state.document.sip,
      handoff: state.document.handoff,
      query: state.document.query,
      fn: state.document.fn,
      integration: state.document.integration,
      messages: state.document.messages,
      createdAt: tool.createdAt.toISOString(),
    };
  }

  private async replaceDraftHeaders(
    tx: any,
    orgId: string,
    toolId: string,
    draftId: string,
    headers: HttpHeaderInput[],
    now: Date,
  ): Promise<void> {
    await tx.delete(toolDraftHttpHeaders).where(and(
      eq(toolDraftHttpHeaders.orgId, orgId),
      eq(toolDraftHttpHeaders.draftId, draftId),
    ));
    if (!headers.length) return;
    await tx.insert(toolDraftHttpHeaders).values(headers.map((header, position) => {
      const id = header.id ?? newId("toolDraftHeader");
      const encrypted = this.encryption.encrypt(header.value, toolDraftHeaderAad(orgId, toolId, draftId, id));
      return {
        id,
        orgId,
        toolId,
        draftId,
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

  private async assertCredentialActive(tx: any, orgId: string, credentialId: string | null, historical = false): Promise<void> {
    if (!credentialId) return;
    const [credential] = await tx.select({ id: organizationCredentials.id }).from(organizationCredentials)
      .where(and(eq(organizationCredentials.id, credentialId), eq(organizationCredentials.orgId, orgId), isNull(organizationCredentials.deletedAt)))
      .limit(1)
      .for("share");
    if (credential) return;
    if (historical) {
      throw Errors.conflict("TOOL_VERSION_DEPENDENCY_MISSING", "This historical tool version references a credential that is no longer active.", { dependency: "credential" });
    }
    throw Errors.notFound("credential");
  }

  private async assertAssistantReferences(tx: any, orgId: string, document: ToolDocument, historical = false): Promise<void> {
    const ids = [...new Set(document.handoff.destinations
      .filter((destination) => destination.type === "assistant" && destination.assistantId.length > 0)
      .map((destination) => destination.assistantId))];
    if (!ids.length) return;
    const rows = await tx.select({ id: assistants.id }).from(assistants)
      .where(and(eq(assistants.orgId, orgId), isNull(assistants.deletedAt), inArray(assistants.id, ids)))
      .for("share");
    if (rows.length === ids.length) return;
    if (historical) {
      throw Errors.conflict("TOOL_VERSION_DEPENDENCY_MISSING", "This historical tool version references an assistant that is no longer active.", { dependency: "assistant" });
    }
    throw Errors.notFound("assistant");
  }

  private async getToolPointer(orgId: string, toolId: string): Promise<{ publishedVersionId: string | null }> {
    const [row] = await this.database.db.select({ publishedVersionId: tools.publishedVersionId }).from(tools)
      .where(and(eq(tools.id, toolId), eq(tools.orgId, orgId), isNull(tools.deletedAt)))
      .limit(1);
    if (!row) throw Errors.notFound("tool");
    return row;
  }

  private async assertTool(tx: any, orgId: string, toolId: string): Promise<void> {
    const [row] = await tx.select({ id: tools.id }).from(tools)
      .where(and(eq(tools.id, toolId), eq(tools.orgId, orgId), isNull(tools.deletedAt)))
      .limit(1);
    if (!row) throw Errors.notFound("tool");
  }

  private async getToolRow(db: any, orgId: string, toolId: string, lock = false): Promise<ToolRow> {
    let query = db.select().from(tools).where(and(
      eq(tools.id, toolId),
      eq(tools.orgId, orgId),
      isNull(tools.deletedAt),
    )).limit(1);
    if (lock) query = query.for("update");
    const [row] = await query;
    if (!row) throw Errors.notFound("tool");
    return row as ToolRow;
  }

  private async getVersionRow(db: any, orgId: string, toolId: string, versionId: string, lock = false): Promise<VersionRow> {
    let query = db.select().from(toolVersions).where(and(
      eq(toolVersions.id, versionId),
      eq(toolVersions.orgId, orgId),
      eq(toolVersions.toolId, toolId),
    )).limit(1);
    if (lock) query = query.for("update");
    const [row] = await query;
    if (!row) throw Errors.notFound("tool_version");
    return row as VersionRow;
  }

  private async getVersionHeaderRows(db: any, orgId: string, toolId: string, versionId: string): Promise<VersionHeaderRow[]> {
    return db.select().from(toolVersionHttpHeaders).where(and(
      eq(toolVersionHttpHeaders.orgId, orgId),
      eq(toolVersionHttpHeaders.toolId, toolId),
      eq(toolVersionHttpHeaders.versionId, versionId),
    )).orderBy(asc(toolVersionHttpHeaders.position));
  }

  private async appendEvents(
    tx: any,
    context: WriteContext,
    orgId: string,
    eventType: OrganizationScopedEventType,
    toolId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const who = actor(context);
    await tx.insert(auditEvents).values({
      id: newId("audit"),
      orgId,
      actorType: who.actorType,
      actorId: who.actorId,
      action: eventType,
      resourceType: "tool",
      resourceId: toolId,
      requestId: context.requestId,
      metadata,
    });
    await emitPlatformEvent(tx, {
      orgId,
      type: eventType,
      aggregateId: toolId,
      payload: { id: toolId, ...metadata },
    });
  }
}
