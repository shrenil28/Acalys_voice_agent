import { sql } from "drizzle-orm";

/**
 * PostgreSQL transaction-scoped advisory locks used to serialize ordering mutations.
 *
 * We intentionally derive a 64-bit lock key inside PostgreSQL with hashtextextended so
 * every API/worker process contends on the same lock without sharing in-memory state.
 * Locks are acquired in lexical order to avoid lock-order inversions/deadlocks when a
 * mutation touches both a source and destination collection.
 */
export async function lockTextKeys(tx: any, keys: readonly string[]): Promise<void> {
  const ordered = [...new Set(keys)].sort();
  for (const key of ordered) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }
}

export function assistantOrderKey(orgId: string, folderId: string | null): string {
  return `acalys:assistant-order:${orgId}:${folderId ?? "__root__"}`;
}

export function assistantRelocationKey(orgId: string): string {
  return `acalys:assistant-relocation:${orgId}`;
}

export function assistantFolderOrderKey(orgId: string): string {
  return `acalys:assistant-folder-order:${orgId}`;
}

export function assistantVersionOrderKey(orgId: string, assistantId: string): string {
  return `acalys:assistant-version-order:${orgId}:${assistantId}`;
}

export function assistantDraftActorKey(orgId: string, assistantId: string, actorKey: string): string {
  return `acalys:assistant-draft-actor:${orgId}:${assistantId}:${actorKey}`;
}

export function toolVersionOrderKey(orgId: string, toolId: string): string {
  return `acalys:tool-version-order:${orgId}:${toolId}`;
}

/**
 * Serialises composition replacement for one Squad.
 *
 * A composition replace deletes every member and re-inserts them. Two of those
 * interleaving would let one transaction's DELETE remove rows the other has
 * already inserted, so the Squad ends up holding a mix of both graphs while both
 * requests report success. Row locks cannot prevent that -- the rows in conflict
 * do not exist yet when the lock would be taken -- so the Squad itself is the
 * thing that has to be locked.
 */
export function squadCompositionKey(orgId: string, squadId: string): string {
  return `squad:composition:${orgId}:${squadId}`;
}

/** Serializes the short database phases that assign one provisioning owner per web Call. */
export function runtimeSessionAdmissionKey(orgId: string, callId: string): string {
  return `acalys:runtime-session-admission:${orgId}:${callId}`;
}

/** Serializes carrier/SIP provisioning and teardown for one phone-number registration. */
export function phoneNumberTelephonyOperationKey(orgId: string, phoneNumberId: string): string {
  return `acalys:phone-number-telephony:${orgId}:${phoneNumberId}`;
}

/**
 * Serializes find-or-create of a carrier account from a credential set, so two registrations
 * or migration passes presenting the same carrier credentials converge on one account.
 */
export function telephonyProviderAccountAdoptionKey(orgId: string, providerKey: string): string {
  return `acalys:telephony-provider-account-adoption:${orgId}:${providerKey}`;
}

/** Serializes reconciliation, rotation and teardown of one outbound trunk binding. */
export function outboundTrunkBindingOperationKey(bindingId: string): string {
  return `acalys:telephony-outbound-trunk:${bindingId}`;
}

export function carrierApplicationOperationKey(applicationId: string): string {
  return `acalys:telephony-carrier-application:${applicationId}`;
}

/** Serializes convergence of one messaging provider binding (a Telnyx messaging profile). */
export function messagingProviderBindingOperationKey(bindingId: string): string {
  return `acalys:messaging-provider-binding:${bindingId}`;
}

/** Serializes assigning one messaging endpoint to (or releasing it from) its provider binding. */
export function messagingEndpointRouteOperationKey(endpointId: string): string {
  return `acalys:messaging-endpoint-route:${endpointId}`;
}

/** Serializes lifecycle changes for one shared LiveKit SIP binding across number jobs. */
export function livekitSipBindingOperationKey(bindingId: string): string {
  return `acalys:livekit-sip-binding:${bindingId}`;
}

/**
 * Serialises recording convergence for one Call.
 *
 * Distinct from the admission key on purpose: recording work runs while a Call is live and
 * again after it ends, and must not queue behind -- or block -- the short admission phases.
 * Convergence reads the artifact, decides one action, and commits an intent, so two passes
 * interleaving could otherwise both decide to start the same segment.
 */
export function callRecordingConvergenceKey(orgId: string, callId: string): string {
  return `acalys:call-recording-convergence:${orgId}:${callId}`;
}

export function livekitSipIpTrunkOperationKey(ipTrunkId: string): string {
  return `acalys:livekit-sip-ip-trunk:${ipTrunkId}`;
}
