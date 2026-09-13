import { Injectable } from "@nestjs/common";
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import {
  assistantSecrets,
  assistantToolBindings,
  assistants,
  assistantVersions,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { ToolVersionService } from "../tools/tool-version.service.js";
import { assistantSecretAad } from "./assistant-secret-aad.js";
import {
  AssistantRuntimeResolveInputSchema,
  AssistantRuntimeVersionLabelSchema,
  type AssistantRuntimeResolveInput,
} from "./assistant-runtime.schemas.js";
import type { AssistantRuntimeConfiguration, AssistantRuntimeWarning } from "./assistant-runtime.types.js";
import { snapshotReusableTools, type AssistantReusableToolSnapshot } from "./assistant-version.schemas.js";
import { verifyAssistantVersionSnapshot } from "./assistant-version-integrity.js";

@Injectable()
export class AssistantRuntimeResolver {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    private readonly toolVersions: ToolVersionService,
  ) {}

  /**
   * Resolve the immutable Assistant/Tool configuration that a future call will execute.
   * Dashboard/API drafts are intentionally not queried anywhere in this code path.
   */
  async resolve(
    orgId: string,
    assistantId: string,
    input: AssistantRuntimeResolveInput,
  ): Promise<AssistantRuntimeConfiguration> {
    const parsed = AssistantRuntimeResolveInputSchema.safeParse(input);
    if (!parsed.success) {
      throw Errors.validation({
        assistantVersion: parsed.error.issues.map((issue) => issue.message).join(" "),
      });
    }

    return this.database.db.transaction((tx) => this.resolveParsedTx(tx, orgId, assistantId, parsed.data));
  }

  /** Validate only the durable scheduling target without resolving current runtime dependencies.
   * A scheduled "current" Call intentionally does not require a published version yet; it may
   * become publishable before execution eligibility. An explicit pin, however, must already name
   * a real published immutable Assistant version so its intent can never drift. */
  async assertSchedulableTx(
    tx: any,
    orgId: string,
    assistantId: string,
    assistantVersion?: string,
  ): Promise<void> {
    const [assistant] = await tx.select({ id: assistants.id }).from(assistants).where(and(
      eq(assistants.id, assistantId),
      eq(assistants.orgId, orgId),
      isNull(assistants.deletedAt),
    )).limit(1).for("share");
    if (!assistant) throw Errors.notFound("assistant");

    if (assistantVersion === undefined) return;
    const parsed = AssistantRuntimeVersionLabelSchema.safeParse(assistantVersion);
    if (!parsed.success) {
      throw Errors.validation({
        assistantVersion: parsed.error.issues.map((issue) => issue.message).join(" "),
      });
    }
    const [version] = await tx.select({ id: assistantVersions.id }).from(assistantVersions).where(and(
      eq(assistantVersions.orgId, orgId),
      eq(assistantVersions.assistantId, assistantId),
      eq(assistantVersions.label, parsed.data),
      isNotNull(assistantVersions.publishedAt),
    )).limit(1).for("share");
    if (!version) {
      throw new ApiError(404, "ASSISTANT_VERSION_NOT_FOUND", "Published Assistant version not found.", {
        assistantId,
        assistantVersion: parsed.data,
      });
    }
  }

  /** Same resolver semantics inside an existing transaction, used by Call creation to make
   * runtime-version selection and durable Call creation one atomic decision. */
  async resolveTx(tx: any, orgId: string, assistantId: string, input: AssistantRuntimeResolveInput): Promise<AssistantRuntimeConfiguration> {
    const parsed = AssistantRuntimeResolveInputSchema.safeParse(input);
    if (!parsed.success) {
      throw Errors.validation({
        assistantVersion: parsed.error.issues.map((issue) => issue.message).join(" "),
      });
    }
    return this.resolveParsedTx(tx, orgId, assistantId, parsed.data);
  }

  private async resolveParsedTx(tx: any, orgId: string, assistantId: string, input: AssistantRuntimeResolveInput): Promise<AssistantRuntimeConfiguration> {
      // Shared lock freezes deletion/current-publication/operational-secret changes while the
      // runtime snapshot is assembled, without blocking concurrent call resolvers.
      const [assistant] = await tx.select({
        id: assistants.id,
        publishedVersionId: assistants.publishedVersionId,
      }).from(assistants).where(and(
        eq(assistants.id, assistantId),
        eq(assistants.orgId, orgId),
        isNull(assistants.deletedAt),
      )).limit(1).for("share");
      if (!assistant) throw Errors.notFound("assistant");

      let version: typeof assistantVersions.$inferSelect | undefined;
      if (input.assistantVersion !== undefined) {
        [version] = await tx.select().from(assistantVersions).where(and(
          eq(assistantVersions.orgId, orgId),
          eq(assistantVersions.assistantId, assistantId),
          eq(assistantVersions.label, input.assistantVersion),
          isNotNull(assistantVersions.publishedAt),
        )).limit(1);
        if (!version) {
          throw new ApiError(404, "ASSISTANT_VERSION_NOT_FOUND", "Published Assistant version not found.", {
            assistantId,
            assistantVersion: input.assistantVersion,
          });
        }
      } else {
        if (!assistant.publishedVersionId) {
          throw Errors.conflict(
            "ASSISTANT_NOT_PUBLISHED",
            "The Assistant must have a published version before it can be used for a call.",
            { assistantId },
          );
        }
        [version] = await tx.select().from(assistantVersions).where(and(
          eq(assistantVersions.id, assistant.publishedVersionId),
          eq(assistantVersions.orgId, orgId),
          eq(assistantVersions.assistantId, assistantId),
          isNotNull(assistantVersions.publishedAt),
        )).limit(1);
        if (!version) {
          throw new ApiError(500, "ASSISTANT_PUBLISHED_VERSION_MISSING", "Assistant published-version pointer is invalid.", {
            assistantId,
            publishedVersionId: assistant.publishedVersionId,
          });
        }
      }

      const snapshot = verifyAssistantVersionSnapshot(version);
      const warnings: AssistantRuntimeWarning[] = [];
      let reusableSelections: AssistantReusableToolSnapshot[];

      const versionedSelections = snapshotReusableTools(snapshot);
      if (versionedSelections) {
        reusableSelections = versionedSelections;
      } else {
        // Legacy V1 snapshots predate versioned reusable Tool selections. Keeping the active
        // materialized selection is the only backward-compatible runtime behavior available;
        // surface an internal warning so this lossy fallback is observable during migration.
        const rows = await tx.select().from(assistantToolBindings).where(and(
          eq(assistantToolBindings.orgId, orgId),
          eq(assistantToolBindings.assistantId, assistantId),
        )).orderBy(asc(assistantToolBindings.position), asc(assistantToolBindings.toolId));
        reusableSelections = rows.map((row: any) => ({
          toolId: row.toolId,
          versionMode: row.versionMode,
          toolVersionId: row.toolVersionId,
        }));
        warnings.push({
          code: "LEGACY_ASSISTANT_VERSION_TOOL_SELECTIONS_UNVERSIONED",
          message: "This legacy Assistant version predates reusable Tool version snapshots; current materialized Tool selections were used.",
        });
      }

      // ToolVersionService locks every active Tool row together in deterministic id order before
      // resolving Latest pointers, then verifies/decrypts immutable Tool version data.
      const resolvedTools = await this.toolVersions.resolveRuntimeSelectionsTx(tx, orgId, reusableSelections);
      const reusableTools = resolvedTools.map((tool, index) => ({
        ...tool,
        versionMode: reusableSelections[index]!.versionMode,
        pinnedVersionId: reusableSelections[index]!.toolVersionId,
      }));

      const serverUrlSecret = await this.readMaterializedServerSecretTx(tx, orgId, assistantId);
      if (!version.publishedAt) {
        // The query requires publishedAt, so reaching this branch means database corruption.
        throw new ApiError(500, "ASSISTANT_VERSION_PUBLICATION_INVALID", "Resolved Assistant version is not published.", {
          assistantId,
          versionId: version.id,
        });
      }

      return {
        orgId,
        assistantId,
        assistantVersionId: version.id,
        assistantVersion: version.label,
        assistantVersionNumber: version.versionNumber,
        selectedBy: input.assistantVersion === undefined ? "current" : "explicit",
        publishedAt: version.publishedAt.toISOString(),
        snapshot,
        reusableTools,
        operational: { serverUrlSecret },
        warnings,
      };
  }

  private async readMaterializedServerSecretTx(tx: any, orgId: string, assistantId: string): Promise<string> {
    const [secret] = await tx.select().from(assistantSecrets).where(and(
      eq(assistantSecrets.orgId, orgId),
      eq(assistantSecrets.assistantId, assistantId),
    )).limit(1);
    if (!secret) return "";

    const envelope = [secret.serverUrlSecretCiphertext, secret.serverUrlSecretIv, secret.serverUrlSecretTag];
    const present = envelope.filter((part) => typeof part === "string" && part.length > 0).length;
    if (present === 0) return "";
    if (present !== 3) {
      throw new ApiError(500, "ASSISTANT_SECRET_INTEGRITY_FAILED", "Assistant operational secret envelope is incomplete.", { assistantId });
    }

    try {
      return this.encryption.decrypt({
        ciphertext: secret.serverUrlSecretCiphertext!,
        iv: secret.serverUrlSecretIv!,
        tag: secret.serverUrlSecretTag!,
        keyVersion: secret.keyVersion,
      }, assistantSecretAad(orgId, assistantId));
    } catch (cause) {
      throw new ApiError(500, "ASSISTANT_SECRET_DECRYPTION_FAILED", "Assistant operational secret failed authenticated decryption.", {
        assistantId,
        cause: cause instanceof Error ? cause.message : "decryption failed",
      });
    }
  }
}
