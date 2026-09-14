import { Injectable } from "@nestjs/common";
import { Database } from "../../common/db/database.js";
import { ApiError } from "../../common/errors/api-error.js";
import { parseWith } from "../../common/validation/zod.js";
import { CreateAssistantSchema } from "../assistants/assistant.schemas.js";
import { AssistantService } from "../assistants/assistant.service.js";
import { readComplianceModeTx } from "../structured-outputs/compliance-policy.service.js";
import type { VapiImportApplyInput } from "./assistant-import.schemas.js";
import { convertVapiAssistant, type ImportReportEntry, type VapiImportResult } from "./vapi-assistant-converter.js";

type WriteContext = Parameters<AssistantService["create"]>[2];

export type VapiImportApplied = {
  readonly assistantId: string;
  readonly revision: number;
  readonly report: readonly ImportReportEntry[];
};

/**
 * The Vapi import: preview, then apply (owner decisions, 14 September 2026).
 *
 * Apply never trusts a client-sent conversion. It converts the source again, against the
 * organization's compliance mode as it is now, and refuses while anything blocks or while the
 * acknowledgements differ in any way from the omissions this conversion reports. The Assistant is
 * then created through the ordinary create path, so every create rule still applies, and the import
 * is recorded on that creation's audit row, in the same transaction, as paths and counts only.
 */
@Injectable()
export class AssistantImportService {
  constructor(
    private readonly database: Database,
    private readonly assistants: AssistantService,
  ) {}

  async previewVapi(orgId: string, source: unknown): Promise<VapiImportResult> {
    // Read as the create path reads it; the mode is judged again inside create's own transaction.
    const mode = await this.database.db.transaction((tx) => readComplianceModeTx(tx, orgId));
    return convertVapiAssistant(source, { organizationComplianceMode: mode });
  }

  async applyVapi(
    orgId: string,
    input: VapiImportApplyInput,
    context: WriteContext,
    idempotency?: { key: string; route: string },
  ): Promise<VapiImportApplied> {
    const result = await this.previewVapi(orgId, input.source);

    if (result.blockingPaths.length > 0) {
      throw new ApiError(422, "IMPORT_BLOCKED", "The Vapi Assistant cannot be imported until the blocking fields are changed in the source.", {
        blockingPaths: result.blockingPaths,
      });
    }

    const acknowledged = new Set(input.acknowledgedOmissions);
    const expected = new Set(result.acknowledgeablePaths);
    const missing = result.acknowledgeablePaths.filter((path) => !acknowledged.has(path));
    const unexpected = [...acknowledged].filter((path) => !expected.has(path));
    if (missing.length > 0 || unexpected.length > 0) {
      throw new ApiError(422, "IMPORT_ACKNOWLEDGEMENT_REQUIRED", "Acknowledge exactly the omissions the preview reports for this source.", {
        missing,
        unexpected,
      });
    }

    const created = await this.assistants.create(
      orgId,
      parseWith(CreateAssistantSchema, result.assistant),
      context,
      // The request hash covers the source, so replaying one key with a different source conflicts.
      // Only the hash is stored: the pasted source, secrets included, never reaches a row.
      idempotency ? { ...idempotency, request: { source: input.source, acknowledgedOmissions: input.acknowledgedOmissions } } : undefined,
      undefined,
      {
        import: {
          source: "vapi",
          convertedCount: result.report.filter((entry) => entry.disposition === "converted").length,
          acknowledgedOmissions: result.acknowledgeablePaths,
          secretsNotImported: result.report.filter((entry) => entry.disposition === "secret_not_imported").map((entry) => entry.path),
        },
      },
    );

    return { assistantId: created.entity.id, revision: created.revision, report: result.report };
  }
}
