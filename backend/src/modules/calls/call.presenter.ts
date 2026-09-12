import type { calls } from "../../common/db/schema.js";
import type { CallStructuredOutputArtifact } from "../structured-outputs/structured-output-artifact.service.js";
import type { CallEntity, DashboardCallEntity, SubscriptionLimits } from "./call.types.js";

type CallRow = typeof calls.$inferSelect;

type CallTargetMetadata = {
  squadId?: string | null;
  /**
   * The Call's structured-output results, already projected for the whole page.
   *
   * Passed in rather than fetched here: a presenter that queried would be an N+1 on every Call
   * list, and the projection is one query for the page.
   */
  structuredOutputs?: CallStructuredOutputArtifact;
};

export function serializeCall(
  row: CallRow,
  subscriptionLimits?: SubscriptionLimits,
  target: CallTargetMetadata = {},
): CallEntity {
  const customer = row.customer as CallEntity["customer"] | null;
  return {
    id: row.id,
    orgId: row.orgId,
    type: row.type,
    status: row.status,
    assistantId: row.assistantId,
    ...(target.squadId ? { squadId: target.squadId } : {}),
    ...(row.assistantVersionRequested ? { assistantVersion: row.assistantVersionRequested } : {}),
    ...(row.resolvedAssistantVersionId ? { resolvedAssistantVersionId: row.resolvedAssistantVersionId } : {}),
    ...(row.resolvedAssistantVersionLabel ? { resolvedAssistantVersion: row.resolvedAssistantVersionLabel } : {}),
    ...(row.phoneNumberId ? { phoneNumberId: row.phoneNumberId } : {}),
    ...(customer ? { customer } : {}),
    assistantOverrides: row.assistantOverrides,
    ...artifactOf(row, target),
    ...(row.scheduleEarliestAt ? {
      schedulePlan: {
        earliestAt: row.scheduleEarliestAt.toISOString(),
        ...(row.scheduleLatestAt ? { latestAt: row.scheduleLatestAt.toISOString() } : {}),
      },
    } : {}),
    cost: row.costMicros / 1_000_000,
    duration: row.durationMs === null ? null : row.durationMs / 1000,
    ...(row.endedReason ? { endedReason: row.endedReason } : {}),
    startedAt: row.startedAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(subscriptionLimits ? { subscriptionLimits } : {}),
  };
}

export function serializeDashboardCall(row: CallRow, metadata: {
  structuredOutputs?: CallStructuredOutputArtifact;
  assistantName: string;
  assistantDeletedAt: Date | null;
  squadId: string | null;
  squadName: string | null;
  squadDeletedAt: Date | null;
  phoneNumber: string | null;
  phoneNumberName: string | null;
  phoneNumberDeletedAt: Date | null;
}): DashboardCallEntity {
  return {
    ...serializeCall(row, undefined, {
      squadId: metadata.squadId,
      ...(metadata.structuredOutputs ? { structuredOutputs: metadata.structuredOutputs } : {}),
    }),
    assistantName: metadata.assistantName,
    assistantDeleted: metadata.assistantDeletedAt !== null,
    squadName: metadata.squadName,
    squadDeleted: metadata.squadId !== null && metadata.squadDeletedAt !== null,
    phoneNumber: metadata.phoneNumber,
    phoneNumberName: metadata.phoneNumberName,
    phoneNumberDeleted: metadata.phoneNumberDeletedAt !== null,
  };
}


/**
 * The Call's artifact, present only when it has something to say.
 *
 * An empty map is omitted rather than sent: `structuredOutputs: {}` on every Call that never
 * had any would tell a reader the extraction ran and found nothing, which is a different claim
 * from "this Call was not configured to extract anything".
 */
function artifactOf(
  row: CallRow,
  target: CallTargetMetadata,
): { artifact?: NonNullable<CallEntity["artifact"]> } {
  const projected = target.structuredOutputs;
  const artifact: NonNullable<CallEntity["artifact"]> = {
    ...(row.artifactVariableValues ? { variableValues: row.artifactVariableValues } : {}),
    ...(projected && Object.keys(projected.structuredOutputs).length
      ? { structuredOutputs: projected.structuredOutputs }
      : {}),
    ...(projected && Object.keys(projected.skippedStructuredOutputs).length
      ? { skippedStructuredOutputs: projected.skippedStructuredOutputs }
      : {}),
    ...(projected && Object.keys(projected.failedStructuredOutputs).length
      ? { failedStructuredOutputs: projected.failedStructuredOutputs }
      : {}),
    ...(projected && Object.keys(projected.pendingStructuredOutputs).length
      ? { pendingStructuredOutputs: projected.pendingStructuredOutputs }
      : {}),
    ...(projected?.structuredOutputsLastUpdatedAt
      ? { structuredOutputsLastUpdatedAt: projected.structuredOutputsLastUpdatedAt }
      : {}),
  };
  return Object.keys(artifact).length > 0 ? { artifact } : {};
}
