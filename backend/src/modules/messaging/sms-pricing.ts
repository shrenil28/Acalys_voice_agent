import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../../common/db/database.js";
import { phoneNumbers } from "../../common/db/schema.js";
import type { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import type { TelephonyProviderCredentials } from "../telephony/providers/telephony-provider-specs.js";
import type { TwilioPriceOutcome } from "../telephony/providers/twilio/twilio-messaging.adapter.js";

export type SmsPriceReader = (credentials: TelephonyProviderCredentials) => { price(sid: string): Promise<TwilioPriceOutcome> };

/** Looks before giving up on a price, with backoff 2, 4, 8 … minutes, capped at 6 hours (about 2 days). */
const MAX_PRICE_ATTEMPTS = 14;

/**
 * Read what settled messages cost from Twilio's record (T7 4b), a bounded batch at a time.
 *
 * Due when a message has a SID, is final (or `sent` for over an hour, which some routes never move
 * past), and its next look is due. Priced is final; a message Twilio does not have, or never
 * prices within the attempts, is `unavailable` -- never a guessed or zero price. Claimed with
 * `SKIP LOCKED` so replicas never look at one message twice at once.
 */
export async function collectSmsPrices(
  db: Database["db"],
  credentials: TelephonyCarrierCredentialResolver,
  readerFor: SmsPriceReader,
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
    RETURNING id, org_id AS "orgId", phone_number_id AS "phoneNumberId", provider_message_id AS "sid", price_attempts AS "attempts"
  `) as unknown as Array<{ id: string; orgId: string; phoneNumberId: string; sid: string; attempts: number }>;

  let priced = 0;
  let unavailable = 0;
  for (const message of due) {
    const [number] = await db.select().from(phoneNumbers)
      .where(and(eq(phoneNumbers.orgId, message.orgId), eq(phoneNumbers.id, message.phoneNumberId))).limit(1);
    const resolved = number ? await credentials.resolve(number).catch(() => null) : null;
    let outcome: TwilioPriceOutcome = { kind: "pending" };
    if (resolved) {
      try {
        outcome = await readerFor(resolved.credentials).price(message.sid);
      } catch {
        outcome = { kind: "pending" };
      }
    }
    const attempts = message.attempts + 1;
    if (outcome.kind === "priced") {
      await db.execute(sql`
        UPDATE sms_messages SET price_state = 'priced', price_micros = ${outcome.micros}, price_currency = ${outcome.currency},
               price_attempts = ${attempts}, price_next_at = NULL
         WHERE id = ${message.id} AND price_state = 'pending'`);
      priced += 1;
    } else if (outcome.kind === "absent" || attempts >= MAX_PRICE_ATTEMPTS) {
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
