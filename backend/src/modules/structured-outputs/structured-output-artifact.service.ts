import { Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { skipSummary } from "./structured-output-conditions.js";
import type { StructuredOutputCondition } from "./structured-output.schemas.js";

/**
 * What a finished Call says about its structured outputs.
 *
 * ## Assembled, never duplicated
 *
 * The runs table is the authority. This projects it into the Call artifact shape on read rather
 * than copying every result onto the Call as it completes: a second stored copy would be one
 * more thing to keep in step, and the first time a rerun updated one and not the other, a
 * customer would be looking at two different answers to the same question.
 *
 * ## The four states are kept apart
 *
 * A skipped output is NOT a failed one, and neither is a pending one. Collapsing them -- a
 * missing key meaning "we don't know" -- is what makes a dashboard show a blank cell for a
 * gate that worked exactly as configured. Each has its own map, and the reference platform's
 * own shape does the same for skipped.
 */

export type StructuredOutputArtifactEntry = {
  readonly name: string;
  /** The extracted value. `null` is a real answer: the conversation did not establish it. */
  readonly result: unknown;
};

export type StructuredOutputSkippedEntry = {
  readonly name: string;
  readonly unmetCondition: StructuredOutputCondition;
  /** A one-line explanation for a UI. Contains no conversation content. */
  readonly reason: string;
};

export type StructuredOutputFailedEntry = {
  readonly name: string;
  /** A stable code from the closed taxonomy. */
  readonly failureCode: string;
  readonly message: string;
};

export type StructuredOutputPendingEntry = {
  readonly name: string;
  readonly state: "queued" | "running";
};

export type CallStructuredOutputArtifact = {
  /** Succeeded, with a stored value. The reference platform's `artifact.structuredOutputs`. */
  readonly structuredOutputs: Record<string, StructuredOutputArtifactEntry>;
  /** Gated by conditions. The reference platform's `artifact.skippedStructuredOutputs`. */
  readonly skippedStructuredOutputs: Record<string, StructuredOutputSkippedEntry>;
  /**
   * Acalys-native: extractions that ran and failed.
   *
   * The reference platform surfaces no equivalent map, so a failed extraction there is
   * indistinguishable from one that was never configured. Acalys reports it, because "the model
   * refused this" and "you never asked for this" are different facts and only one is actionable.
   */
  readonly failedStructuredOutputs: Record<string, StructuredOutputFailedEntry>;
  /** Acalys-native: extraction still in progress, so a reader knows to look again. */
  readonly pendingStructuredOutputs: Record<string, StructuredOutputPendingEntry>;
  /** When the newest of these results was completed. */
  readonly structuredOutputsLastUpdatedAt: string | null;
};

type ProjectionRow = {
  call_id: string;
  plan_key: string;
  state: "queued" | "running" | "succeeded" | "skipped" | "failed";
  output_name: string;
  result: { value: unknown } | null;
  result_stored: boolean;
  result_suppressed_reason: string | null;
  skipped_condition: StructuredOutputCondition | null;
  failure_code: string | null;
  failure_message: string | null;
  completed_at: string | null;
};

@Injectable()
export class StructuredOutputArtifactService {
  constructor(private readonly database: Database) {}

  /**
   * Project one page of Calls in a single query.
   *
   * `DISTINCT ON (call_id, plan_key)` with the newest run first is what makes a manual rerun
   * REPLACE that one output's entry while leaving every other output on the Call untouched --
   * the property the rerun API depends on, expressed once, here.
   */
  async projectForCalls(orgId: string, callIds: readonly string[]): Promise<Map<string, CallStructuredOutputArtifact>> {
    const projections = new Map<string, CallStructuredOutputArtifact>();
    if (callIds.length === 0) return projections;

    const rows = await this.database.db.execute<ProjectionRow>(sql`
      SELECT DISTINCT ON (call_id, plan_key)
             call_id, plan_key, state, output_name, result, result_stored,
             result_suppressed_reason, skipped_condition, failure_code, failure_message, completed_at
        FROM structured_output_runs
       WHERE org_id = ${orgId}
         AND call_id IN ${idList(callIds)}
         AND origin <> 'preview'
       ORDER BY call_id, plan_key, created_at DESC, id DESC
    `);

    for (const row of rows as unknown as ProjectionRow[]) {
      const current = projections.get(row.call_id) ?? emptyArtifact();
      projections.set(row.call_id, merge(current, row));
    }
    return projections;
  }

  async projectForCall(orgId: string, callId: string): Promise<CallStructuredOutputArtifact> {
    const projections = await this.projectForCalls(orgId, [callId]);
    return projections.get(callId) ?? emptyArtifact();
  }
}

function emptyArtifact(): CallStructuredOutputArtifact {
  return {
    structuredOutputs: {},
    skippedStructuredOutputs: {},
    failedStructuredOutputs: {},
    pendingStructuredOutputs: {},
    structuredOutputsLastUpdatedAt: null,
  };
}

function merge(artifact: CallStructuredOutputArtifact, row: ProjectionRow): CallStructuredOutputArtifact {
  const next: CallStructuredOutputArtifact = {
    structuredOutputs: { ...artifact.structuredOutputs },
    skippedStructuredOutputs: { ...artifact.skippedStructuredOutputs },
    failedStructuredOutputs: { ...artifact.failedStructuredOutputs },
    pendingStructuredOutputs: { ...artifact.pendingStructuredOutputs },
    structuredOutputsLastUpdatedAt: newest(artifact.structuredOutputsLastUpdatedAt, row.completed_at),
  };

  switch (row.state) {
    case "succeeded":
      /**
       * A succeeded run whose value was NOT stored appears nowhere in the value map.
       *
       * That is the compliance case working: the extraction ran and was delivered, and storage
       * was declined. Reporting `result: null` here would state that the conversation
       * established nothing, which is a different and false claim.
       */
      if (row.result_stored && row.result) {
        (next.structuredOutputs as Record<string, StructuredOutputArtifactEntry>)[row.plan_key] = {
          name: row.output_name,
          result: row.result.value,
        };
      }
      break;
    case "skipped":
      if (row.skipped_condition) {
        (next.skippedStructuredOutputs as Record<string, StructuredOutputSkippedEntry>)[row.plan_key] = {
          name: row.output_name,
          unmetCondition: row.skipped_condition,
          reason: skipSummary(row.skipped_condition),
        };
      }
      break;
    case "failed":
      (next.failedStructuredOutputs as Record<string, StructuredOutputFailedEntry>)[row.plan_key] = {
        name: row.output_name,
        failureCode: row.failure_code ?? "extraction_failed",
        message: row.failure_message ?? "This extraction failed.",
      };
      break;
    default:
      (next.pendingStructuredOutputs as Record<string, StructuredOutputPendingEntry>)[row.plan_key] = {
        name: row.output_name,
        state: row.state,
      };
      break;
  }

  return next;
}

function newest(current: string | null, candidate: string | null): string | null {
  if (!candidate) return current;
  if (!current) return new Date(candidate).toISOString();
  return new Date(candidate) > new Date(current) ? new Date(candidate).toISOString() : current;
}

function idList(ids: readonly string[]) {
  return sql`(${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`;
}
