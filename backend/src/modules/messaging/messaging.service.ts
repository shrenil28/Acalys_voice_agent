import { Injectable } from "@nestjs/common";
import { and, desc, eq, isNull, lt, sql, type SQL } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import {
  calls, phoneNumbers, runtimeSessions, smsMessages, smsRecipientConsents, type SmsMessageState,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { sha256, sha256Hex } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { env } from "../../config/env.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { reserveSmsSendTx } from "../telephony/outbound/outbound-calling-policy.js";
import {
  activeEndpointByAddress, endpointById, endpointCapabilities, endpointCredentials, endpointForNumber, numberSmsCapabilities,
} from "./messaging-endpoints.js";
import { smsKeyword } from "./sms-keywords.js";
import {
  SMS_ERROR, SMS_FAILURE_RECIPIENT_OPTED_OUT,
  type MessagingEndpointRef, type NormalizedDeliveryEvent, type NormalizedDeliveryState, type NormalizedInboundSms,
  type ProviderSendResult,
} from "./sms-domain.js";
import { SmsProviderNotImplementedError, SmsProviderRegistry } from "./sms-provider-registry.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Row = typeof smsMessages.$inferSelect;

/** Texts one Call may send through the SMS Tool. */
export const MAX_SMS_PER_CALL = 3;

const TOOL_REFUSALS: Readonly<Record<string, string>> = {
  SMS_RECIPIENT_OPTED_OUT: "sms_recipient_opted_out",
  SMS_DAILY_CAP_REACHED: "sms_daily_cap_reached",
  OUTBOUND_DESTINATION_NOT_ALLOWED: "sms_destination_not_allowed",
  EMERGENCY_NUMBER_REFUSED: "sms_destination_not_allowed",
  VALIDATION_ERROR: "sms_destination_not_allowed",
};

/** How far along a message is; a report that is not further along is a duplicate or out of order. */
const RANK: Readonly<Record<SmsMessageState, number>> = {
  requested: 0, outcome_unknown: 0, queued: 1, sent: 2, delivered: 3, undelivered: 3, failed: 3, received: 3,
};

/** A normalized state as a row state; `unknown` is not one, and is ignored by the caller. */
function rowState(state: NormalizedDeliveryState | undefined): SmsMessageState {
  return state === undefined || state === "unknown" ? "queued" : state;
}

/** A provider code as the integer `carrier_error_code` column holds it, when it is numeric. */
function numericCode(code: string | undefined): number | null {
  return code !== undefined && /^[1-9][0-9]{0,5}$/.test(code) ? Number(code) : null;
}

/** The message as the API returns it. Numbers are the organization's own data; the body until purged. */
export function presentSmsMessage(row: Row) {
  const outbound = row.direction === "outbound";
  return {
    id: row.id,
    phoneNumberId: row.phoneNumberId,
    endpointId: row.endpointId,
    direction: row.direction,
    from: outbound ? row.acalysNumber : row.counterpartNumber,
    to: outbound ? row.counterpartNumber : row.acalysNumber,
    body: row.body,
    bodyPurged: row.bodyPurgedAt !== null,
    state: row.state,
    failureCode: row.failureCode,
    carrierErrorCode: row.carrierErrorCode,
    providerErrorCode: row.providerErrorCode,
    source: row.source,
    callId: row.callId,
    createdAt: row.createdAt.toISOString(),
    sentAt: row.sentAt?.toISOString() ?? null,
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    /** What the carrier charged, once it said; `unavailable` is never a guessed or zero price. */
    price: {
      state: row.priceState,
      micros: row.priceMicros,
      currency: row.priceCurrency,
    },
  };
}

/** Which sending identity a request names: a phone number of the organization, or an endpoint. */
export type SmsSendFrom = { readonly phoneNumberId: string } | { readonly endpointId: string };

/**
 * SMS on organization endpoints: send, delivery reports, inbound, opt-out (T7 4a/4b, phase 1).
 *
 * The provider-neutral core. It owns policy, persistence and tenants, and knows no provider: an
 * adapter chosen by `SmsProviderRegistry` speaks to the provider and hands back normalized results.
 *
 * ## Sending
 *
 * Every send is idempotent by the caller's key, refused for an opted-out recipient BEFORE anything
 * else, held to the organization's SMS policy (switch, destination rules, daily cap) under the
 * policy row lock, and committed as `requested` before the provider is asked. Providers cannot be
 * asked to deduplicate a send, so an answer that is lost is `outcome_unknown` and is never sent
 * again; the delivery report, whose URL names the row, settles it.
 *
 * ## Opt-out
 *
 * Per organization and recipient, whatever the provider: from inbound STOP/START keywords and from
 * a provider refusing a send as unsubscribed (normalized to `recipient_opted_out`). Checked before
 * every send, so moving a sender to another provider cannot reach someone who said STOP.
 */
@Injectable()
export class MessagingService {
  constructor(
    private readonly database: Database,
    private readonly credentials: TelephonyCarrierCredentialResolver,
    private readonly providers: SmsProviderRegistry,
  ) {}

  async send(
    orgId: string,
    input: SmsSendFrom & { to: string; body: string },
    origin: { source: "api" } | { source: "tool"; callId: string },
    idempotencyKey: string,
  ) {
    const base = env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/+$/, "");
    // Without a public address there is nowhere for delivery reports to arrive, and a send whose
    // outcome can never be learned is one Acalys should not make.
    if (base === "") throw new ApiError(503, "SMS_UNAVAILABLE", "This deployment cannot send SMS yet.", {}, true);

    const keyHash = sha256Hex(`sms-send:${idempotencyKey}`);
    // The sender's identity as before phase 1 for a phone number, so keys issued then still replay.
    const sender = "phoneNumberId" in input ? input.phoneNumberId : `endpoint:${input.endpointId}`;
    const requestHash = sha256Hex(JSON.stringify([
      sender, input.to, input.body, origin.source, origin.source === "tool" ? origin.callId : null,
    ]));

    let committed: { row: Row; replay: boolean; endpoint: MessagingEndpointRef | null };
    try {
      committed = await this.database.db.transaction(async (tx) => {
        const replay = await this.replayTx(tx, orgId, keyHash, requestHash);
        if (replay) return { row: replay, replay: true, endpoint: null };
        const endpoint = await this.sendingEndpointTx(tx, orgId, input);
        if (input.to === endpoint.address) {
          throw Errors.validation({ to: "A number cannot text itself." });
        }
        const [consent] = await tx.select({ status: smsRecipientConsents.status }).from(smsRecipientConsents)
          .where(and(eq(smsRecipientConsents.orgId, orgId), eq(smsRecipientConsents.recipient, input.to))).limit(1);
        if (consent?.status === "opted_out") {
          throw new ApiError(422, SMS_ERROR.recipientOptedOut, "This recipient has opted out of texts from this organization.");
        }
        await reserveSmsSendTx(tx, { orgId, to: input.to });
        const [row] = await tx.insert(smsMessages).values({
          id: newId("smsMessage"),
          orgId,
          phoneNumberId: endpoint.phoneNumberId,
          endpointId: endpoint.id,
          direction: "outbound",
          provider: endpoint.provider,
          acalysNumber: endpoint.address,
          counterpartNumber: input.to,
          body: input.body,
          state: "requested",
          source: origin.source,
          callId: origin.source === "tool" ? origin.callId : null,
          idempotencyKeyHash: keyHash,
          requestHash,
        }).returning();
        await this.emitStatusTx(tx, row!);
        return { row: row!, replay: false, endpoint };
      });
    } catch (error) {
      // Two requests with one key raced: the loser reads what the winner committed.
      if (isPostgresConstraint(error, "23505", "sms_messages_idempotency_idx")) {
        const replay = await this.database.db.transaction((tx) => this.replayTx(tx, orgId, keyHash, requestHash));
        if (replay) return presentSmsMessage(replay);
      }
      throw error;
    }
    if (committed.replay || !committed.endpoint) return presentSmsMessage(committed.row);

    const { row, endpoint } = committed;
    const adapter = this.providers.get(endpoint.provider);
    const credentials = await endpointCredentials(this.database.db, this.credentials, adapter, endpoint);
    if (credentials === null) return presentSmsMessage(await this.settleSend(row, { type: "credentials" }));
    const callbackPath = adapter.deliveryCallbackPath(endpoint, row.id);
    let outcome: ProviderSendResult;
    try {
      outcome = await adapter.send({
        credentials: credentials ?? null,
        from: { kind: endpoint.kind, address: endpoint.address, providerResourceId: endpoint.providerResourceId },
        to: row.counterpartNumber,
        body: input.body,
        statusCallbackUrl: callbackPath ? `${base}${callbackPath}` : null,
      });
    } catch {
      outcome = { type: "outcome_unknown" };
    }
    return presentSmsMessage(await this.settleSend(row, outcome));
  }

  /**
   * The SMS Tool's send (T7 4b). The recipient is the Tool's preset (a number or template), else
   * the number the model gave, else the Call's customer -- the Vapi/Retell behaviour (owner
   * decision 2026-10-03). Because a caller can talk a model into naming a number, every recipient
   * passes the same gates as any text: opt-out, the outbound destination rules (emergency,
   * blocked ranges, country allowlist), the daily cap, and at most MAX_SMS_PER_CALL per Call. The
   * sender is the Tool's endpoint (one of the organization's own) or the Call's number. Idempotent
   * per tool call, so a session retry never texts twice.
   */
  async sendForCall(
    orgId: string,
    callId: string,
    request: { body: string; to?: string | null; fromNumber: string | null; toolCallId: string },
    authority: { sessionId: string; leaseToken: string },
  ): Promise<{ kind: "sent" } | { kind: "failed"; code: string }> {
    // Fenced like a transfer: only the worker that still holds this Call's live lease may text.
    const [session] = await this.database.db.select({ state: runtimeSessions.state, hash: runtimeSessions.executionLeaseTokenHash })
      .from(runtimeSessions).where(and(
        eq(runtimeSessions.id, authority.sessionId), eq(runtimeSessions.orgId, orgId), eq(runtimeSessions.callId, callId),
      )).limit(1);
    if (!session || session.state !== "active" || session.hash !== sha256(authority.leaseToken)) {
      return { kind: "failed", code: "sms_not_available" };
    }
    const [call] = await this.database.db.select({
      type: calls.type, phoneNumberId: calls.phoneNumberId, customer: calls.customer,
    }).from(calls).where(and(eq(calls.orgId, orgId), eq(calls.id, callId))).limit(1);
    if (!call) return { kind: "failed", code: "sms_not_available" };
    // The Tool's recipient (preset or model-given), else the Call's customer. Either way it passes
    // the same opt-out, destination rules and caps below as any text.
    const to = request.to ?? (call.customer as { number?: unknown } | null)?.number;
    if (typeof to !== "string" || !/^\+[1-9][0-9]{6,14}$/.test(to)) return { kind: "failed", code: "sms_not_available" };

    // The Tool names its sender by address; it must be one of this organization's live endpoints.
    let from: SmsSendFrom | null = call.phoneNumberId ? { phoneNumberId: call.phoneNumberId } : null;
    if (request.fromNumber) {
      const endpoint = await activeEndpointByAddress(this.database.db, orgId, request.fromNumber);
      from = endpoint ? (endpoint.phoneNumberId ? { phoneNumberId: endpoint.phoneNumberId } : { endpointId: endpoint.id }) : null;
    }
    if (!from) return { kind: "failed", code: "sms_not_available" };

    const [{ sent }] = await this.database.db.execute(sql`
      SELECT count(*)::int AS sent FROM sms_messages WHERE org_id = ${orgId} AND call_id = ${callId}
    `) as unknown as [{ sent: number }];
    const key = `tool:${callId}:${request.toolCallId}`;
    let message: ReturnType<typeof presentSmsMessage>;
    try {
      // A retry of a tool call already sent replays it, so the limit is checked only for new ones.
      const [replay] = await this.database.db.select({ id: smsMessages.id }).from(smsMessages).where(and(
        eq(smsMessages.orgId, orgId), eq(smsMessages.idempotencyKeyHash, sha256Hex(`sms-send:${key}`)),
      )).limit(1);
      if (!replay && sent >= MAX_SMS_PER_CALL) return { kind: "failed", code: "sms_call_limit_reached" };
      message = await this.send(orgId, { ...from, to, body: request.body }, { source: "tool", callId }, key);
    } catch (error) {
      const code = error instanceof ApiError ? TOOL_REFUSALS[error.code] : undefined;
      return { kind: "failed", code: code ?? "sms_not_available" };
    }
    if (message.state === "outcome_unknown") return { kind: "failed", code: "sms_outcome_unknown" };
    if (message.state === "failed" || message.state === "undelivered") {
      return { kind: "failed", code: message.failureCode === SMS_FAILURE_RECIPIENT_OPTED_OUT ? "sms_recipient_opted_out" : "sms_failed" };
    }
    return { kind: "sent" };
  }

  async list(orgId: string, query: { limit: number; after?: string | undefined; phoneNumberId?: string | undefined }) {
    const filters: SQL[] = [eq(smsMessages.orgId, orgId)];
    if (query.after) filters.push(lt(smsMessages.id, query.after));
    if (query.phoneNumberId) filters.push(eq(smsMessages.phoneNumberId, query.phoneNumberId));
    const rows = await this.database.db.select().from(smsMessages).where(and(...filters))
      .orderBy(desc(smsMessages.id)).limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    return { items: page.map(presentSmsMessage), nextCursor: rows.length > query.limit ? page.at(-1)!.id : null };
  }

  async get(orgId: string, id: string) {
    const [row] = await this.database.db.select().from(smsMessages)
      .where(and(eq(smsMessages.orgId, orgId), eq(smsMessages.id, id))).limit(1);
    if (!row) throw Errors.notFound("sms_message");
    return presentSmsMessage(row);
  }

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
      // A report naming another message's provider id is not about this one.
      if (!row || (row.providerMessageId !== null && row.providerMessageId !== event.providerMessageId)) return "ignored";
      const further = RANK[next] > RANK[row.state] || (row.state === "outcome_unknown" && RANK[next] >= 1);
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
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(smsMessages.id, row.id)).returning();
      if (event.failure?.code === SMS_FAILURE_RECIPIENT_OPTED_OUT) {
        await this.recordConsentTx(tx, row.orgId, row.counterpartNumber, "opted_out", "STOP", "carrier_refusal", row.id);
      }
      if (further) await this.emitStatusTx(tx, updated!);
      return "applied";
    });
  }

  /**
   * A verified, normalized inbound text to one of this organization's endpoints. Opt-out keywords
   * update consent. Recorded once per provider message id; nothing here replies or runs an Assistant.
   */
  async receiveInbound(endpoint: MessagingEndpointRef, sms: NormalizedInboundSms): Promise<"recorded" | "duplicate" | "ignored"> {
    // Texts to an endpoint that is off, that cannot receive, or to another address are not ours to record.
    if (!endpoint.active || sms.provider !== endpoint.provider || sms.to !== endpoint.address) return "ignored";
    if (!endpointCapabilities(this.providers, endpoint).inbound) return "ignored";
    return this.database.db.transaction(async (tx) => {
      const inserted = await tx.insert(smsMessages).values({
        id: newId("smsMessage"),
        orgId: endpoint.orgId,
        phoneNumberId: endpoint.phoneNumberId,
        endpointId: endpoint.id,
        direction: "inbound",
        provider: sms.provider,
        providerMessageId: sms.providerMessageId,
        acalysNumber: endpoint.address,
        counterpartNumber: sms.from,
        body: sms.text.slice(0, 1600),
        state: "received",
        source: "inbound",
      }).onConflictDoNothing().returning();
      const row = inserted[0];
      if (!row) return "duplicate";
      const keyword = smsKeyword(sms.text);
      if (keyword?.intent === "opt_out" || keyword?.intent === "opt_in") {
        await this.recordConsentTx(
          tx, endpoint.orgId, sms.from, keyword.intent === "opt_out" ? "opted_out" : "opted_in", keyword.keyword, "inbound_keyword", row.id,
        );
      }
      await emitPlatformEvent(tx, {
        orgId: endpoint.orgId,
        type: "sms_message.received",
        aggregateId: row.id,
        payload: { id: row.id, phoneNumberId: row.phoneNumberId, endpointId: row.endpointId, keyword: keyword?.intent ?? null },
      });
      return "recorded";
    });
  }

  /**
   * The endpoint a send goes out from, checked in order: it exists and is this organization's, its
   * provider has an adapter and an implemented capability, it is on, and it can send.
   */
  private async sendingEndpointTx(tx: Transaction, orgId: string, from: SmsSendFrom): Promise<MessagingEndpointRef> {
    if ("phoneNumberId" in from) {
      const [number] = await tx.select().from(phoneNumbers).where(and(
        eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, from.phoneNumberId), isNull(phoneNumbers.deletedAt),
      )).limit(1);
      if (!number) throw Errors.notFound("phone_number");
      const capabilities = numberSmsCapabilities(this.providers, number.provider, number.number);
      if (!this.providers.has(number.provider) || !capabilities.implemented || !number.number) {
        throw new ApiError(409, SMS_ERROR.providerUnavailable, "SMS is not available for this number's provider.");
      }
      const endpoint = await endpointForNumber(tx, orgId, number.id);
      // `sms_enabled` is still the customer's switch; the endpoint is its projection. Both must agree.
      if (!number.smsEnabled || !endpoint?.active) {
        throw new ApiError(409, SMS_ERROR.notEnabledOnNumber, "Turn on SMS for this number before sending from it.");
      }
      if (!endpointCapabilities(this.providers, endpoint).outbound) {
        throw new ApiError(409, SMS_ERROR.outboundUnsupported, "This number cannot send texts.");
      }
      return endpoint;
    }
    const endpoint = await endpointById(tx, orgId, from.endpointId);
    if (!endpoint) throw new ApiError(404, SMS_ERROR.endpointNotFound, "No such messaging endpoint in this organization.");
    if (!endpoint.active) throw new ApiError(409, SMS_ERROR.endpointInactive, "This messaging endpoint is not active.");
    if (!this.providers.has(endpoint.provider)) throw new SmsProviderNotImplementedError(endpoint.provider);
    const capabilities = endpointCapabilities(this.providers, endpoint);
    if (!capabilities.implemented) {
      throw new ApiError(409, SMS_ERROR.providerUnavailable, "SMS is not available for this endpoint's provider.");
    }
    if (!capabilities.outbound) throw new ApiError(409, SMS_ERROR.outboundUnsupported, "This endpoint cannot send texts.");
    return endpoint;
  }

  private async replayTx(tx: Transaction, orgId: string, keyHash: string, requestHash: string): Promise<Row | null> {
    const [existing] = await tx.select().from(smsMessages)
      .where(and(eq(smsMessages.orgId, orgId), eq(smsMessages.idempotencyKeyHash, keyHash))).limit(1);
    if (!existing) return null;
    if (existing.requestHash !== requestHash) {
      throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "This Idempotency-Key was already used for a different message.");
    }
    return existing;
  }

  private async settleSend(row: Row, result: ProviderSendResult | { type: "credentials" }): Promise<Row> {
    return this.database.db.transaction(async (tx) => {
      let change: Partial<typeof smsMessages.$inferInsert>;
      if (result.type === "credentials") {
        change = { state: "failed", failureCode: "carrier_credentials_unavailable" };
      } else if (result.type === "accepted") {
        change = { state: rowState(result.state), providerMessageId: result.providerMessageId };
        if (change.state === "failed" || change.state === "undelivered") change.failureCode = "carrier_refused";
      } else if (result.type === "refused") {
        change = {
          state: "failed",
          failureCode: result.failure.code,
          carrierErrorCode: numericCode(result.failure.providerCode),
          providerErrorCode: result.failure.providerCode ?? null,
        };
      } else {
        change = { state: "outcome_unknown" };
      }
      // Scoped to `requested`: a delivery report that raced ahead of this answer already said more.
      const [updated] = await tx.update(smsMessages).set({ ...change, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(smsMessages.id, row.id), eq(smsMessages.state, "requested"))).returning();
      if (result.type === "refused" && result.failure.code === SMS_FAILURE_RECIPIENT_OPTED_OUT) {
        await this.recordConsentTx(tx, row.orgId, row.counterpartNumber, "opted_out", "STOP", "carrier_refusal", row.id);
      }
      if (updated) await this.emitStatusTx(tx, updated);
      return updated ?? (await tx.select().from(smsMessages).where(eq(smsMessages.id, row.id)).limit(1))[0]!;
    });
  }

  private async recordConsentTx(
    tx: Transaction,
    orgId: string,
    recipient: string,
    status: "opted_out" | "opted_in",
    keyword: string,
    source: "inbound_keyword" | "carrier_refusal",
    sourceMessageId: string,
  ): Promise<void> {
    await tx.insert(smsRecipientConsents).values({ orgId, recipient, status, keyword, source, sourceMessageId })
      .onConflictDoUpdate({
        target: [smsRecipientConsents.orgId, smsRecipientConsents.recipient],
        set: { status, keyword, source, sourceMessageId, changedAt: sql`clock_timestamp()` },
      });
  }

  private async emitStatusTx(tx: Transaction, row: Row): Promise<void> {
    await emitPlatformEvent(tx, {
      orgId: row.orgId,
      type: "sms_message.status_changed",
      aggregateId: row.id,
      payload: { id: row.id, phoneNumberId: row.phoneNumberId, endpointId: row.endpointId, state: row.state, failureCode: row.failureCode },
    });
  }
}
