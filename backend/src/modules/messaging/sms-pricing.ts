import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../../common/db/database.js";
import { messagingEndpoints } from "../../common/db/schema.js";
import type { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { endpointCredentials, endpointRef } from "./messaging-endpoints.js";
import type { NormalizedSmsPriceResult } from "./sms-domain.js";
import type { SmsProviderRegistry } from "./sms-provider-registry.js";

/** Looks before giving up on a price, with backoff 2, 4, 8 … minutes, capped at 6 hours (about 2 days). */
const MAX_PRICE_ATTEMPTS = 14;

/**
 * Read what settled messages cost from each provider's own record (T7 4b), a bounded batch at a
 * time, through the message's provider adapter.
 *
 * Due when a message has a provider id, is final (or `sent` for over an hour, which some routes
 * never move past), and its next look is due. Known is final; a provider with no price lookup, a
 * message it no longer has, or one never priced within the attempts is `unavailable` -- never a
 * guessed or zero price. Claimed with `SKIP LOCKED` so replicas never look at one message twice.
 */
export async function collectSmsPrices(
  db: Database["db"],
  credentials: TelephonyCarrierCredentialResolver,
  providers: SmsProviderRegistry,
  limit = 50,
): Promise<{ priced: number; unavailable: number }> {
  const due = await db.execute(sql`
    UPDATE sms_messages SET price_next_at = clock_timestamp() + interval '5 minutes'
     WHERE id IN (
       SELECT id FROM sms_messages
        WHERE price_state = 'pending' AND provider_message_id IS NOT NULL
          AND (state IN ('delivered', 'undelivered', 'failed', 'received')
               OR (state = 'sent' AND updated_at < clock_timestamp() - interval '1 hour'))
          AND (price_next_at IS NULL OR price_next_at <= clock_timestamp())
          AND created_at < clock_timestamp() - interval '1 minute'
        ORDER BY price_next_at NULLS FIRST, created_at
        LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    RETURNING id, org_id AS "orgId", endpoint_id AS "endpointId", provider, provider_message_id AS "providerMessageId",
              price_attempts AS "attempts"
  `) as unknown as Array<{ id: string; orgId: string; endpointId: string | null; provider: string; providerMessageId: string; attempts: number }>;

  let priced = 0;
  let unavailable = 0;
  for (const message of due) {
    const adapter = providers.has(message.provider) ? providers.get(message.provider) : null;
    const [row] = message.endpointId
      ? await db.select().from(messagingEndpoints)
        .where(and(eq(messagingEndpoints.orgId, message.orgId), eq(messagingEndpoints.id, message.endpointId))).limit(1)
      : [];
    let outcome: NormalizedSmsPriceResult;
    if (!adapter?.fetchPrice || !row) {
      outcome = { status: "unavailable" };
    } else {
      outcome = { status: "pending" };
      const resolved = await endpointCredentials(db, credentials, adapter, endpointRef(row));
      if (resolved !== null) {
        try {
          outcome = await adapter.fetchPrice({ credentials: resolved ?? null, providerMessageId: message.providerMessageId });
        } catch {
          outcome = { status: "pending" };
        }
      }
    }
    const attempts = message.attempts + 1;
    if (outcome.status === "known") {
      await db.execute(sql`
        UPDATE sms_messages SET price_state = 'priced', price_micros = ${outcome.amountMicros}, price_currency = ${outcome.currency},
               price_attempts = ${attempts}, price_next_at = NULL
         WHERE id = ${message.id} AND price_state = 'pending'`);
      priced += 1;
    } else if (outcome.status === "unavailable" || attempts >= MAX_PRICE_ATTEMPTS) {
      await db.execute(sql`
        UPDATE sms_messages SET price_state = 'unavailable', price_attempts = ${attempts}, price_next_at = NULL
         WHERE id = ${message.id} AND price_state = 'pending'`);
      unavailable += 1;
    } else {
      const minutes = Math.min(360, 2 ** attempts);
      await db.execute(sql`
        UPDATE sms_messages SET price_attempts = ${attempts},
               price_next_at = clock_timestamp() + make_interval(mins => ${minutes})
         WHERE id = ${message.id} AND price_state = 'pending'`);
    }
  }
  return { priced, unavailable };
}
