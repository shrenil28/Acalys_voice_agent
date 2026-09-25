import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { inboundCallCapacityLeases } from "../../../common/db/schema.js";
import { newId } from "../../../common/security/ids.js";
import type { InboundMediaTransaction } from "./inbound-telephony-transport.js";

/** Acquire the shared organization capacity slot for one admitted inbound call. */
export async function reserveInboundCapacityTx(
  tx: InboundMediaTransaction,
  input: { orgId: string; admissionId: string; callId: string },
): Promise<string> {
  const id = newId("inboundCapacityLease");
  await tx.insert(inboundCallCapacityLeases).values({
    id,
    orgId: input.orgId,
    admissionId: input.admissionId,
    callId: input.callId,
  });
  return id;
}

/** Release by admission identity. Replays are deliberate no-ops. */
export async function releaseInboundCapacityForAdmissionsTx(
  tx: InboundMediaTransaction,
  admissionIds: readonly string[],
  reason: string,
): Promise<number> {
  if (admissionIds.length === 0) return 0;
  const released = await tx.update(inboundCallCapacityLeases).set({
    releasedAt: sql`clock_timestamp()`,
    releaseReason: boundedReason(reason),
    updatedAt: sql`clock_timestamp()`,
  }).where(and(
    inArray(inboundCallCapacityLeases.admissionId, [...admissionIds]),
    isNull(inboundCallCapacityLeases.releasedAt),
  )).returning({ id: inboundCallCapacityLeases.id });
  return released.length;
}

/** Release by Call identity when runtime or Call lifecycle evidence is authoritative. */
export async function releaseInboundCapacityForCallTx(
  tx: InboundMediaTransaction,
  input: { orgId: string; callId: string },
  reason: string,
): Promise<boolean> {
  const released = await tx.update(inboundCallCapacityLeases).set({
    releasedAt: sql`clock_timestamp()`,
    releaseReason: boundedReason(reason),
    updatedAt: sql`clock_timestamp()`,
  }).where(and(
    eq(inboundCallCapacityLeases.orgId, input.orgId),
    eq(inboundCallCapacityLeases.callId, input.callId),
    isNull(inboundCallCapacityLeases.releasedAt),
  )).returning({ id: inboundCallCapacityLeases.id });
  return released.length > 0;
}

function boundedReason(reason: string): string {
  const bounded = reason.trim().slice(0, 256);
  return bounded || "unspecified";
}
