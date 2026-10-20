import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../../common/db/database.js";
import { auditEvents, messagingSenderTransports } from "../../common/db/schema.js";
import { newId } from "../../common/security/ids.js";

type Reader = Pick<Database["db"], "select">;
type Writer = Pick<Database["db"], "select" | "insert" | "update">;
type TransportRow = typeof messagingSenderTransports.$inferSelect;

/**
 * Sender transport (SMS phase 4B): whether the endpoint's provider account is configured to carry
 * a sender that exists only as provider-side configuration (an India Header whitelisted as a
 * Sender ID), for providers whose capabilities say so (`senderTransport: "verified_configuration"`).
 *
 * Generic over providers. Ready only when verified (by an Acalys operator against the provider's
 * record, or later a provider API), the account is enabled for messaging, the switch is on, and no
 * provider answer since has proven the configuration wrong. A proof of wrong configuration is
 * recorded here (`action_code`) and never as a registration rejection.
 */

export type SenderTransportStatus = "not_configured" | "action_required" | "disabled" | "ready";

export type SenderTransportState = {
  readonly status: SenderTransportStatus;
  /** Why it is not ready: one stable code per unmet condition, in order. */
  readonly reasons: readonly string[];
  readonly senderStatus: TransportRow["senderStatus"] | null;
  readonly accountMessaging: TransportRow["accountMessaging"] | null;
  readonly enabled: boolean;
  readonly actionCode: string | null;
  readonly senderVerifiedAt: Date | null;
  readonly lastAcceptedAt: Date | null;
};

export const SENDER_TRANSPORT_NOT_READY = "SMS_SENDER_TRANSPORT_NOT_READY";

export function senderTransportState(row: TransportRow | null | undefined): SenderTransportState {
  if (!row) {
    return {
      status: "not_configured", reasons: ["sender_transport_unverified", "provider_account_messaging_unknown"], senderStatus: null, accountMessaging: null, enabled: true,
      actionCode: null, senderVerifiedAt: null, lastAcceptedAt: null,
    };
  }
  const reasons: string[] = [];
  if (row.senderStatus === "unverified") reasons.push("sender_transport_unverified");
  if (row.accountMessaging !== "enabled") reasons.push(row.accountMessaging === "not_enabled" ? "provider_account_messaging_not_enabled" : "provider_account_messaging_unknown");
  if (row.actionCode) reasons.push(`provider_${row.actionCode}`);
  if (!row.enabled) reasons.push("sender_transport_disabled");
  const status: SenderTransportStatus = reasons.length === 0 ? "ready" : !row.enabled && reasons.length === 1 ? "disabled" : "action_required";
  return {
    status, reasons, senderStatus: row.senderStatus, accountMessaging: row.accountMessaging, enabled: row.enabled,
    actionCode: row.actionCode, senderVerifiedAt: row.senderVerifiedAt, lastAcceptedAt: row.lastAcceptedAt,
  };
}

export async function senderTransportTx(db: Reader, orgId: string, endpointId: string): Promise<SenderTransportState> {
  const [row] = await db.select().from(messagingSenderTransports)
    .where(and(eq(messagingSenderTransports.orgId, orgId), eq(messagingSenderTransports.endpointId, endpointId))).limit(1);
  return senderTransportState(row);
}

/** The provider proved the sender's configuration wrong: action needed until verified again. */
export async function markSenderTransportActionTx(db: Writer, orgId: string, endpointId: string, actionCode: string): Promise<void> {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(actionCode)) return;
  await db.update(messagingSenderTransports).set({ actionCode, actionAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(messagingSenderTransports.orgId, orgId), eq(messagingSenderTransports.endpointId, endpointId)));
}

/** A send the provider accepted: evidence the configuration carried a text at least once. */
export async function recordSenderTransportAcceptedTx(db: Writer, orgId: string, endpointId: string): Promise<void> {
  await db.update(messagingSenderTransports).set({ lastAcceptedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(messagingSenderTransports.orgId, orgId), eq(messagingSenderTransports.endpointId, endpointId)));
}

/**
 * What only an Acalys operator records, having checked the provider's own record (the account's
 * Sender ID configuration and its SMS enablement): the sender verified -- which clears any earlier
 * provider-proven mismatch -- or reset to unverified. Audited with the operator's name.
 */
export async function setSenderTransportVerification(
  database: Database, orgId: string, endpointId: string,
  input: { verified: boolean; accountMessaging: "unknown" | "enabled" | "not_enabled" }, operator: string,
): Promise<SenderTransportState> {
  return database.db.transaction(async (tx) => {
    const values = input.verified
      ? { senderStatus: "manual_verified" as const, senderVerifiedAt: new Date(), senderVerifiedBy: operator.slice(0, 128), actionCode: null, actionAt: null }
      : { senderStatus: "unverified" as const, senderVerifiedAt: null, senderVerifiedBy: null };
    const [row] = await tx.insert(messagingSenderTransports).values({ orgId, endpointId, ...values, accountMessaging: input.accountMessaging })
      .onConflictDoUpdate({
        target: messagingSenderTransports.endpointId,
        set: { ...values, accountMessaging: input.accountMessaging, updatedAt: new Date() },
        // Never across organizations: an endpoint id of another organization is not updated.
        setWhere: eq(messagingSenderTransports.orgId, orgId),
      }).returning();
    if (!row) throw new Error("No such sender in this organization.");
    await tx.insert(auditEvents).values({
      id: newId("audit"), orgId, actorType: "system", actorId: null, action: "messaging.sender_transport_verification_set",
      resourceType: "messaging_endpoint", resourceId: endpointId, requestId: null,
      metadata: { operator, verified: input.verified, accountMessaging: input.accountMessaging },
    });
    return senderTransportState(row);
  });
}

/** The customer's switch for a sender's transport. Turning it on never verifies anything. */
export async function setSenderTransportEnabledTx(db: Writer, orgId: string, endpointId: string, enabled: boolean): Promise<SenderTransportState> {
  const [row] = await db.insert(messagingSenderTransports).values({ orgId, endpointId, enabled })
    .onConflictDoUpdate({
      target: messagingSenderTransports.endpointId,
      set: { enabled, updatedAt: new Date() },
      setWhere: eq(messagingSenderTransports.orgId, orgId),
    }).returning();
  return senderTransportState(row);
}
