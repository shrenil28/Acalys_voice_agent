import { Injectable } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { messagingPreferenceObservations, smsMessages, type SmsMessageState } from "../../common/db/schema.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { newId } from "../../common/security/ids.js";
import { MessagingComplianceService } from "./compliance/messaging-compliance.service.js";
import { MessagingConsentService } from "./compliance/messaging-consent.service.js";
import { endpointById, endpointCountry } from "./messaging-endpoints.js";
import { markSenderTransportActionTx } from "./messaging-sender-transport.js";
import { e164Country } from "./sms-capabilities.js";
import {
  SMS_FAILURE_RECIPIENT_OPTED_OUT, SMS_FAILURE_RECIPIENT_PREFERENCE_BLOCKED,
  type NormalizedDeliveryEvent, type NormalizedDeliveryState, type NormalizedSmsFailure,
} from "./sms-domain.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Row = typeof smsMessages.$inferSelect;

/** How far along a message is; a report that is not further along is a duplicate or out of order. */
export const SMS_STATE_RANK: Readonly<Record<SmsMessageState, number>> = {
  requested: 0, outcome_unknown: 0, queued: 1, sent: 2, delivered: 3, undelivered: 3, failed: 3, received: 3,
};

/** A normalized state as a row state; `unknown` is not one, and is ignored by the caller. */
export function rowState(state: NormalizedDeliveryState | undefined): SmsMessageState {
  return state === undefined || state === "unknown" ? "queued" : state;
}

/** A provider code as the integer `carrier_error_code` column holds it, when it is numeric. */
export function numericCode(code: string | undefined): number | null {
  return code !== undefined && /^[1-9][0-9]{0,5}$/.test(code) ? Number(code) : null;
}

/**
 * How long a network preference refusal is kept and may hold back texts of its category (owner
 * decision 2026-10-21: seven days). A recipient may change a preference; nothing is assumed forever.
 */
const PREFERENCE_OBSERVATION_LIFETIME = "7 days";

/**
 * What a provider says about a text after it was sent (SMS phase 4B, extracted from the core so
 * the telephony worker's status sweep applies reports exactly as the webhook routes do): moving a
 * message forward only, and recording what a failure means beyond the message -- a provider's
 * opt-out (consent ledger), a sender configuration it proved wrong (transport needs action), or a
 * network preference refusal (observed and expiring, never consent). Provider-neutral.
 */
@Injectable()
export class SmsDeliveryService {
  constructor(
    private readonly database: Database,
    private readonly compliance: MessagingComplianceService,
    private readonly consent: MessagingConsentService,
  ) {}

  /**
   * A verified, normalized delivery report for one of this organization's outbound messages.
   * Moves the message forward only; learns the provider's id if the send's own answer was lost.
   */
  async applyDeliveryEvent(input: {
    orgId: string;
    endpointId: string;
    messageId: string;
    event: NormalizedDeliveryEvent;
  }): Promise<"applied" | "ignored"> {
    const event = input.event;
    if (event.state === "unknown") return "ignored";
    const next: SmsMessageState = event.state;
    return this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(smsMessages).where(and(
        eq(smsMessages.orgId, input.orgId), eq(smsMessages.id, input.messageId),
        eq(smsMessages.endpointId, input.endpointId), eq(smsMessages.direction, "outbound"),
        eq(smsMessages.provider, event.provider),
      )).limit(1).for("update");
      // A report naming another message's provider id, or another recipient, is not about this one.
      if (!row || (row.providerMessageId !== null && row.providerMessageId !== event.providerMessageId)) return "ignored";
      if (event.recipient !== undefined && event.recipient !== row.counterpartNumber) return "ignored";
      const further = SMS_STATE_RANK[next] > SMS_STATE_RANK[row.state] || (row.state === "outcome_unknown" && SMS_STATE_RANK[next] >= 1);
      const learnsId = row.providerMessageId === null;
      if (!further && !learnsId) return "ignored";
      const failed = next === "failed" || next === "undelivered";
      const providerCode = event.failure?.providerCode;
      const [updated] = await tx.update(smsMessages).set({
        ...(learnsId ? { providerMessageId: event.providerMessageId } : {}),
        ...(further ? {
          state: next,
          ...(failed ? {
            failureCode: event.failure?.code ?? "delivery_failed",
            carrierErrorCode: numericCode(providerCode),
            providerErrorCode: providerCode ?? null,
          } : {}),
          ...(next === "sent" || next === "delivered" ? { sentAt: row.sentAt ?? sql`clock_timestamp()` } : {}),
          ...(next === "delivered" ? { deliveredAt: sql`clock_timestamp()` } : {}),
        } : {}),
        ...(event.providerUnits !== undefined && Number.isInteger(event.providerUnits) && event.providerUnits >= 0 && event.providerUnits <= 1000
          ? { providerUnits: event.providerUnits } : {}),
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(smsMessages.id, row.id)).returning();
      if (event.failure?.code === SMS_FAILURE_RECIPIENT_OPTED_OUT) await this.recordProviderRevocationTx(tx, row);
      // Once: a repeated or late failure report observes nothing new.
      if (further && failed && event.failure) await this.recordFailureEffectsTx(tx, row, event.failure, event.provider);
      if (further) await this.emitStatusTx(tx, updated!);
      return "applied";
    });
  }

  /** A provider refused a send as unsubscribed: the recipient's carrier said so, for every provider. */
  async recordProviderRevocationTx(tx: Transaction, row: Row): Promise<void> {
    await this.consent.recordObservedTx(tx, {
      orgId: row.orgId, recipient: row.counterpartNumber, kind: "revoked", source: "provider",
      endpointId: row.endpointId, sourceMessageId: row.id,
    });
  }

  /**
   * What a provider's failure says beyond the message: a sender configuration it proved wrong
   * (the transport needs action), or a network preference refusal (observed, dated, expiring --
   * never a consent revocation). In the transaction that records the failure.
   */
  async recordFailureEffectsTx(tx: Transaction, row: Row, failure: NormalizedSmsFailure, provider: string): Promise<void> {
    if (!row.endpointId) return;
    if (failure.senderTransportAction) await markSenderTransportActionTx(tx, row.orgId, row.endpointId, failure.senderTransportAction);
    if (failure.code !== SMS_FAILURE_RECIPIENT_PREFERENCE_BLOCKED) return;
    const endpoint = await endpointById(tx, row.orgId, row.endpointId);
    const jurisdiction = (endpoint ? endpointCountry(endpoint) : null) ?? e164Country(row.counterpartNumber);
    if (!jurisdiction) return;
    // The refused text's category, from the same verified records it was sent with.
    const regulatory = endpoint ? await this.compliance.transportParametersTx(tx, endpoint, row.templateId) : null;
    await tx.insert(messagingPreferenceObservations).values({
      id: newId("messagingPreferenceObservation"),
      orgId: row.orgId,
      recipient: row.counterpartNumber,
      jurisdiction,
      observation: "preference_blocked",
      category: regulatory?.category ?? null,
      provider,
      providerCode: failure.providerCode && /^[A-Za-z0-9_.:-]{1,64}$/.test(failure.providerCode) ? failure.providerCode : null,
      endpointId: row.endpointId,
      sourceMessageId: row.id,
      expiresAt: sql`clock_timestamp() + ${PREFERENCE_OBSERVATION_LIFETIME}::interval`,
    }).onConflictDoNothing();
  }

  async emitStatusTx(tx: Transaction, row: Row): Promise<void> {
    await emitPlatformEvent(tx, {
      orgId: row.orgId,
      type: "sms_message.status_changed",
      aggregateId: row.id,
      payload: { id: row.id, phoneNumberId: row.phoneNumberId, endpointId: row.endpointId, state: row.state, failureCode: row.failureCode },
    });
  }
}
