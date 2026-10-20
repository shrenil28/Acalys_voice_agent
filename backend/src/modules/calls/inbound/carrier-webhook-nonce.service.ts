import { Injectable } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { carrierWebhookNonces } from "../../../common/db/schema.js";
import type { CarrierReplayGuard } from "../../telephony/providers/carrier-webhook-adapter.js";

/** Longer than any carrier redelivery schedule by orders of magnitude; rows are tiny. */
export const CARRIER_WEBHOOK_NONCE_RETENTION_DAYS = 90;

export type NonceClaim = "fresh" | "redelivery" | "conflict";

/**
 * Single-use nonces for carriers that sign the URL and a nonce but not the body (Vobiz).
 *
 * The first request to carry a nonce binds it to a digest of that whole request. The same nonce
 * with the same digest is that request again -- a carrier retry -- and flows through the
 * idempotent consumers as before. The same nonce with any other digest is someone reusing a
 * genuine signature on a body of their own, and is refused.
 */
@Injectable()
export class CarrierWebhookNonceService {
  constructor(private readonly database: Database) {}

  async claim(input: { provider: string; accountIdentifier: string; guard: CarrierReplayGuard }): Promise<NonceClaim> {
    const inserted = await this.database.db.insert(carrierWebhookNonces).values({
      provider: input.provider,
      accountIdentifier: input.accountIdentifier,
      nonce: input.guard.nonce,
      requestDigest: input.guard.requestDigest,
      firstSeenAt: sql`clock_timestamp()`,
      retainUntil: sql`clock_timestamp() + make_interval(days => ${CARRIER_WEBHOOK_NONCE_RETENTION_DAYS}::int)`,
    }).onConflictDoNothing().returning({ nonce: carrierWebhookNonces.nonce });
    if (inserted.length > 0) return "fresh";
    // Lost the insert: a committed row exists (ON CONFLICT waits for a concurrent insert to settle).
    const [existing] = await this.database.db.select({ requestDigest: carrierWebhookNonces.requestDigest })
      .from(carrierWebhookNonces).where(and(
        eq(carrierWebhookNonces.provider, input.provider),
        eq(carrierWebhookNonces.accountIdentifier, input.accountIdentifier),
        eq(carrierWebhookNonces.nonce, input.guard.nonce),
      )).limit(1);
    // Purged between the two statements: treat as a conflict rather than guess.
    if (!existing) return "conflict";
    return existing.requestDigest === input.guard.requestDigest ? "redelivery" : "conflict";
  }

  /** Delete nonces past their retention, a bounded batch at a time. Returns how many went. */
  async purgeExpired(limit = 1_000): Promise<number> {
    const deleted = await this.database.db.execute(sql`
      DELETE FROM carrier_webhook_nonces
       WHERE (provider, account_identifier, nonce) IN (
         SELECT provider, account_identifier, nonce FROM carrier_webhook_nonces
          WHERE retain_until < clock_timestamp()
          ORDER BY retain_until
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
       )
      RETURNING nonce`);
    return (deleted as unknown as unknown[]).length;
  }
}
