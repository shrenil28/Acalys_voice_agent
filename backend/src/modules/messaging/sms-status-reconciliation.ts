import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../../common/db/database.js";
import { messagingEndpoints } from "../../common/db/schema.js";
import type { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { endpointCredentials, endpointRef } from "./messaging-endpoints.js";
import type { SmsDeliveryService } from "./sms-delivery.service.js";
import type { SmsProviderRegistry } from "./sms-provider-registry.js";

/** Lookups before giving up: 10, 20, 40 ... minutes, capped at 6 hours (about two days in all). */
const MAX_STATUS_CHECKS = 12;
/** A report may simply be on its way; nothing is looked up for a text younger than this. */
const FIRST_CHECK_AFTER_MINUTES = 10;

/**
 * Delivery reports that never came (SMS phase 4B), recovered from the provider's own record, a
 * bounded batch at a time, through each message's adapter (`fetchStatus`). For providers that
 * report by callback only, nothing here runs.
 *
 * Due: an outbound text with a provider id, accepted but not settled (`queued` or `sent`), older
 * than ten minutes, whose next look is due. What the provider says is applied exactly as a
 * webhook report would be -- forward only, its failure effects recorded once. A text whose send
 * answer was lost has no provider id and is never looked up or re-sent: it stays
 * `outcome_unknown` until a report naming it arrives. Claimed with `SKIP LOCKED`, so replicas never
 * look at one message twice; conservative, so provider rate limits are never approached.
 */
export async function reconcileSmsStatuses(
  db: Database["db"],
  credentials: TelephonyCarrierCredentialResolver,
  providers: SmsProviderRegistry,
  delivery: Pick<SmsDeliveryService, "applyDeliveryEvent">,
  options: { limit?: number; firstCheckAfterMinutes?: number } = {},
): Promise<{ checked: number; settled: number }> {
  const limit = options.limit ?? 25;
  const firstCheckAfter = options.firstCheckAfterMinutes ?? FIRST_CHECK_AFTER_MINUTES;
  const capable = providers.list().filter((adapter) => adapter.fetchStatus).map((adapter) => adapter.provider);
  if (capable.length === 0) return { checked: 0, settled: 0 };
  const due = await db.execute(sql`
    UPDATE sms_messages SET status_next_at = clock_timestamp() + interval '10 minutes'
     WHERE id IN (
       SELECT id FROM sms_messages
        WHERE direction = 'outbound' AND provider_message_id IS NOT NULL AND state IN ('queued', 'sent')
          AND provider IN (${sql.join(capable.map((provider) => sql`${provider}`), sql`, `)})
          AND status_check_attempts < ${MAX_STATUS_CHECKS}
          AND (status_next_at IS NULL OR status_next_at <= clock_timestamp())
          AND created_at < clock_timestamp() - make_interval(mins => ${firstCheckAfter})
        ORDER BY status_next_at NULLS FIRST, created_at
        LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    RETURNING id, org_id AS "orgId", endpoint_id AS "endpointId", provider, provider_message_id AS "providerMessageId",
              status_check_attempts AS "attempts"
  `) as unknown as Array<{ id: string; orgId: string; endpointId: string | null; provider: string; providerMessageId: string; attempts: number }>;

  let settled = 0;
  for (const message of due) {
    const attempts = message.attempts + 1;
    const minutes = Math.min(360, 10 * 2 ** (attempts - 1));
    await db.execute(sql`
      UPDATE sms_messages SET status_check_attempts = ${attempts}, status_next_at = clock_timestamp() + make_interval(mins => ${minutes})
       WHERE id = ${message.id}`);
    const adapter = providers.get(message.provider);
    const [row] = message.endpointId
      ? await db.select().from(messagingEndpoints)
        .where(and(eq(messagingEndpoints.orgId, message.orgId), eq(messagingEndpoints.id, message.endpointId))).limit(1)
      : [];
    if (!row || !adapter.fetchStatus) continue;
    const resolved = await endpointCredentials(db, credentials, adapter, endpointRef(row));
    if (resolved === null) continue;
    let event;
    try {
      event = await adapter.fetchStatus({ credentials: resolved ?? null, providerMessageId: message.providerMessageId });
    } catch {
      continue;
    }
    if (!event || event.providerMessageId !== message.providerMessageId) continue;
    const applied = await delivery.applyDeliveryEvent({ orgId: message.orgId, endpointId: row.id, messageId: message.id, event });
    if (applied === "applied") settled += 1;
  }
  return { checked: due.length, settled };
}
