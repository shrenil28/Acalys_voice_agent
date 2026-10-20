import { Injectable } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { carrierWebhookEvents, type CarrierWebhookEventOutcome } from "../../../common/db/schema.js";
import { newId } from "../../../common/security/ids.js";
import { env } from "../../../config/env.js";
import type {
  CarrierEventEvidence,
  CarrierWebhookEventKind,
} from "../../telephony/providers/carrier-webhook-adapter.js";

export type RecordedCarrierEvent = {
  readonly id: string;
  /** A redelivery of an event already in the ledger. */
  readonly duplicate: boolean;
  /** Already handled to completion: a redelivery that must not be applied again. */
  readonly processed: boolean;
  readonly outcome: CarrierWebhookEventOutcome | null;
};

/**
 * The carrier event ledger: every AUTHENTICATED carrier webhook, once.
 *
 * Called only after the carrier signature and account ownership verified, so a forged request
 * never reaches it. What it keeps is evidence -- which event, how many deliveries, the provider's
 * ordering, redacted facts and what Acalys did -- never the body, a phone number or a secret.
 *
 * ## Recording and processing are two steps on purpose
 *
 * `record` commits before the event is acted on, and `markProcessed` after. A crash in between
 * leaves the row `received`; the carrier's retry finds it unprocessed and it is applied then.
 * Every consumer is idempotent (admissions by carrier identity, reconciliation monotonically),
 * so a reapplied event changes nothing that a first application did not.
 */
@Injectable()
export class CarrierEventLedgerService {
  constructor(private readonly database: Database) {}

  async record(input: {
    orgId: string;
    provider: string;
    eventKind: CarrierWebhookEventKind;
    phoneNumberId: string;
    providerAccountIdentifier: string;
    providerCallId: string;
    evidence: CarrierEventEvidence;
    /** An unsigned provider delivery token, for forensics only. Never the identity. */
    deliveryId?: string | null;
  }): Promise<RecordedCarrierEvent> {
    const retentionDays = env().CARRIER_EVENT_RETENTION_DAYS;
    const deliveryId = input.deliveryId && /^[\x21-\x7e]{1,256}$/.test(input.deliveryId) ? input.deliveryId : null;
    // One statement: an insert, or -- for a redelivery -- a count. `xmax <> 0` distinguishes the
    // two (a freshly inserted row has no updating transaction), so two concurrent deliveries of
    // one event cannot both believe they were first.
    const [row] = await this.database.db.insert(carrierWebhookEvents).values({
      id: newId("carrierWebhookEvent"),
      orgId: input.orgId,
      provider: input.provider,
      eventKind: input.eventKind,
      phoneNumberId: input.phoneNumberId,
      providerAccountIdentifier: input.providerAccountIdentifier,
      providerCallId: input.providerCallId,
      identitySource: input.evidence.identity.source,
      identityKey: input.evidence.identity.key,
      providerDeliveryId: deliveryId,
      providerSequence: input.evidence.sequence,
      providerOccurredAt: input.evidence.occurredAt,
      facts: input.evidence.facts as unknown as Record<string, unknown>,
      firstReceivedAt: sql`clock_timestamp()`,
      lastReceivedAt: sql`clock_timestamp()`,
      retainUntil: sql`clock_timestamp() + make_interval(days => ${retentionDays}::int)`,
    }).onConflictDoUpdate({
      target: [carrierWebhookEvents.provider, carrierWebhookEvents.identitySource, carrierWebhookEvents.identityKey],
      set: {
        deliveryCount: sql`${carrierWebhookEvents.deliveryCount} + 1`,
        lastReceivedAt: sql`greatest(${carrierWebhookEvents.lastReceivedAt}, clock_timestamp())`,
      },
    }).returning({
      id: carrierWebhookEvents.id,
      processingState: carrierWebhookEvents.processingState,
      outcome: carrierWebhookEvents.outcome,
      duplicate: sql<boolean>`(xmax <> 0)`,
    });
    return {
      id: row!.id,
      duplicate: row!.duplicate,
      processed: row!.processingState === "processed",
      outcome: row!.outcome ?? null,
    };
  }

  /**
   * Whether a later event for the same carrier call has already been applied.
   *
   * Carriers deliver late and out of order. When the provider numbers its callbacks, an event
   * numbered below one already processed is recorded as `stale` rather than applied: it proposes
   * a state the call has moved past. (Reconciliation is monotonic regardless, so this is a
   * second line, and a race between two processes that both pass it is still harmless.)
   */
  async supersededBy(provider: string, providerCallId: string, sequence: number | null): Promise<boolean> {
    if (sequence === null) return false;
    const [later] = await this.database.db.select({ id: carrierWebhookEvents.id }).from(carrierWebhookEvents).where(and(
      eq(carrierWebhookEvents.provider, provider),
      eq(carrierWebhookEvents.providerCallId, providerCallId),
      eq(carrierWebhookEvents.processingState, "processed"),
      sql`${carrierWebhookEvents.providerSequence} > ${sequence}`,
      sql`${carrierWebhookEvents.outcome} <> 'stale'`,
    )).limit(1);
    return later !== undefined;
  }

  /** The one forward move. A row already processed keeps its first outcome. */
  async markProcessed(id: string, outcome: CarrierWebhookEventOutcome): Promise<void> {
    await this.database.db.update(carrierWebhookEvents).set({
      processingState: "processed",
      processedAt: sql`clock_timestamp()`,
      outcome,
    }).where(and(eq(carrierWebhookEvents.id, id), eq(carrierWebhookEvents.processingState, "received")));
  }

  /** Delete rows past their retention, a bounded batch at a time. Returns how many went. */
  async purgeExpired(limit = 1_000): Promise<number> {
    const deleted = await this.database.db.execute(sql`
      DELETE FROM carrier_webhook_events
       WHERE id IN (
         SELECT id FROM carrier_webhook_events
          WHERE retain_until < clock_timestamp()
          ORDER BY retain_until
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
       )
      RETURNING id`);
    return (deleted as unknown as unknown[]).length;
  }
}
