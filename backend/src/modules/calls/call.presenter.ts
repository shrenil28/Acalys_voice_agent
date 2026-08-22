import type { calls } from "../../common/db/schema.js";
import type { CallEntity, DashboardCallEntity, SubscriptionLimits } from "./call.types.js";

type CallRow = typeof calls.$inferSelect;

type CallTargetMetadata = {
  squadId?: string | null;
};

/**
 * Serializes a database call row into a call entity.
 *
 * @param subscriptionLimits - Optional subscription limits to include in the entity.
 * @param target - Optional target metadata, including the squad identifier.
 * @returns The serialized call entity with normalized timestamps, cost, and duration.
 */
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

/**
 * Builds a dashboard representation of a call with related assistant, squad, and phone-number metadata.
 *
 * @param metadata - Related entity names, identifiers, and deletion timestamps used to enrich the call
 * @returns The serialized dashboard call
 */
export function serializeDashboardCall(row: CallRow, metadata: {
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
    ...serializeCall(row, undefined, { squadId: metadata.squadId }),
    assistantName: metadata.assistantName,
    assistantDeleted: metadata.assistantDeletedAt !== null,
    squadName: metadata.squadName,
    squadDeleted: metadata.squadId !== null && metadata.squadDeletedAt !== null,
    phoneNumber: metadata.phoneNumber,
    phoneNumberName: metadata.phoneNumberName,
    phoneNumberDeleted: metadata.phoneNumberDeletedAt !== null,
  };
}
