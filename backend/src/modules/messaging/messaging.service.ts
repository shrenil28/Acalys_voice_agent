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
import { TwilioMessagingAdapter, type TwilioSendOutcome } from "../telephony/providers/twilio/twilio-messaging.adapter.js";
import { telephonySupports, twilioCredentials, type TelephonyProviderCredentials } from "../telephony/providers/telephony-provider-specs.js";
import { smsKeyword } from "./sms-keywords.js";
import { smsFailureCode, smsStateForTwilioStatus } from "./twilio-sms-status.js";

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

export type SmsSender = (credentials: TelephonyProviderCredentials) => Pick<TwilioMessagingAdapter, "send">;

/** The message as the API returns it. Numbers are the organization's own data; the body until purged. */
export function presentSmsMessage(row: Row) {
  const outbound = row.direction === "outbound";
  return {
    id: row.id,
    phoneNumberId: row.phoneNumberId,
    direction: row.direction,
    from: outbound ? row.acalysNumber : row.counterpartNumber,
    to: outbound ? row.counterpartNumber : row.acalysNumber,
    body: row.body,
    bodyPurged: row.bodyPurgedAt !== null,
    state: row.state,
    failureCode: row.failureCode,
    carrierErrorCode: row.carrierErrorCode,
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

/**
 * SMS on organization numbers (T7 slice 4a): send, delivery reports, inbound, opt-out.
 *
 * ## Sending
 *
 * Every send is idempotent by the caller's key, refused for an opted-out recipient BEFORE anything
 * else, held to the organization's SMS policy (switch, destination rules, daily cap) under the
 * policy row lock, and committed as `requested` before Twilio is asked. Twilio cannot deduplicate
 * a send, so an answer that is lost is `outcome_unknown` and is never sent again; the status
 * callback names this row and settles it with the real SID and state.
 *
 * ## Opt-out
 *
 * Acalys keeps its own per-organization record, from inbound STOP/START keywords and from Twilio
 * refusing a send as unsubscribed (21610), and refuses before the carrier is ever asked. Twilio's
 * own keyword handling and auto-replies stay in force on top; Acalys sends no replies of its own.
 */
@Injectable()
export class MessagingService {
  /** Replaceable in tests, like every carrier seam. */
  senders: SmsSender = (credentials) => {
    const twilio = twilioCredentials(credentials);
    return new TwilioMessagingAdapter(twilio.accountSid, twilio.authToken);
  };

  constructor(
    private readonly database: Database,
    private readonly credentials: TelephonyCarrierCredentialResolver,
  ) {}

  async send(
    orgId: string,
    input: { phoneNumberId: string; to: string; body: string },
    origin: { source: "api" } | { source: "tool"; callId: string },
    idempotencyKey: string,
  ) {
    const base = env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/+$/, "");
    // Without a public address there is nowhere for delivery reports to arrive, and a send whose
    // outcome can never be learned is one Acalys should not make.
    if (base === "") throw new ApiError(503, "SMS_UNAVAILABLE", "This deployment cannot send SMS yet.", {}, true);

    const keyHash = sha256Hex(`sms-send:${idempotencyKey}`);
    const requestHash = sha256Hex(JSON.stringify([
      input.phoneNumberId, input.to, input.body, origin.source, origin.source === "tool" ? origin.callId : null,
    ]));

    let committed: { row: Row; replay: boolean; number: typeof phoneNumbers.$inferSelect | null };
    try {
      committed = await this.database.db.transaction(async (tx) => {
        const replay = await this.replayTx(tx, orgId, keyHash, requestHash);
        if (replay) return { row: replay, replay: true, number: null };
        const [number] = await tx.select().from(phoneNumbers).where(and(
          eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, input.phoneNumberId), isNull(phoneNumbers.deletedAt),
        )).limit(1);
        if (!number) throw Errors.notFound("phone_number");
        if (!telephonySupports(number.provider, "sms") || number.provider !== "twilio" || !number.number) {
          throw new ApiError(409, "SMS_PROVIDER_UNAVAILABLE", "SMS is not available for this number's provider.");
        }
        if (!number.smsEnabled) {
          throw new ApiError(409, "SMS_NOT_ENABLED_ON_NUMBER", "Turn on SMS for this number before sending from it.");
        }
        if (input.to === number.number) {
          throw Errors.validation({ to: "A number cannot text itself." });
        }
        const [consent] = await tx.select({ status: smsRecipientConsents.status }).from(smsRecipientConsents)
          .where(and(eq(smsRecipientConsents.orgId, orgId), eq(smsRecipientConsents.recipient, input.to))).limit(1);
        if (consent?.status === "opted_out") {
          throw new ApiError(422, "SMS_RECIPIENT_OPTED_OUT", "This recipient has opted out of texts from this organization.");
        }
        await reserveSmsSendTx(tx, { orgId, to: input.to });
        const [row] = await tx.insert(smsMessages).values({
          id: newId("smsMessage"),
          orgId,
          phoneNumberId: number.id,
          direction: "outbound",
          provider: "twilio",
          acalysNumber: number.number,
          counterpartNumber: input.to,
          body: input.body,
          state: "requested",
          source: origin.source,
          callId: origin.source === "tool" ? origin.callId : null,
          idempotencyKeyHash: keyHash,
          requestHash,
        }).returning();
        await this.emitStatusTx(tx, row!);
        return { row: row!, replay: false, number };
      });
    } catch (error) {
      // Two requests with one key raced: the loser reads what the winner committed.
      if (isPostgresConstraint(error, "23505", "sms_messages_idempotency_idx")) {
        const replay = await this.database.db.transaction((tx) => this.replayTx(tx, orgId, keyHash, requestHash));
        if (replay) return presentSmsMessage(replay);
      }
      throw error;
    }
    if (committed.replay || !committed.number) return presentSmsMessage(committed.row);

    const row = committed.row;
    const resolved = await this.credentials.resolve(committed.number);
    if (!resolved) return presentSmsMessage(await this.settleSend(row, { kind: "credentials" }));
    let outcome: TwilioSendOutcome;
    try {
      outcome = await this.senders(resolved.credentials).send({
        to: row.counterpartNumber,
        from: row.acalysNumber,
        body: input.body,
        statusCallback: `${base}/carrier/twilio/sms-status/${row.phoneNumberId}/${row.id}`,
      });
    } catch {
      outcome = { kind: "unknown" };
    }
    return presentSmsMessage(await this.settleSend(row, { kind: "sent", outcome }));
  }

  /**
   * The SMS Tool's send (T7 4b). The recipient is the Tool's preset (a number or template), else
   * the number the model gave, else the Call's customer -- the Vapi/Retell behaviour (owner
   * decision 2026-10-03). Because a caller can talk a model into naming a number, every recipient
   * passes the same gates as any text: opt-out, the outbound destination rules (emergency,
   * blocked ranges, country allowlist), the daily cap, and at most MAX_SMS_PER_CALL per Call. The
   * sender is the Tool's number (one of the organization's own) or the Call's. Idempotent per
   * tool call, so a session retry never texts twice.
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

    let phoneNumberId = call.phoneNumberId;
    if (request.fromNumber) {
      const [own] = await this.database.db.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(
        eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.number, request.fromNumber), isNull(phoneNumbers.deletedAt),
      )).limit(1);
      phoneNumberId = own?.id ?? null;
    }
    if (!phoneNumberId) return { kind: "failed", code: "sms_not_available" };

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
      message = await this.send(orgId, { phoneNumberId, to, body: request.body }, { source: "tool", callId }, key);
    } catch (error) {
      const code = error instanceof ApiError ? TOOL_REFUSALS[error.code] : undefined;
      return { kind: "failed", code: code ?? "sms_not_available" };
    }
    if (message.state === "outcome_unknown") return { kind: "failed", code: "sms_outcome_unknown" };
    if (message.state === "failed" || message.state === "undelivered") {
      return { kind: "failed", code: message.failureCode === "recipient_opted_out" ? "sms_recipient_opted_out" : "sms_failed" };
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

  /** A Twilio delivery report for one of this organization's outbound messages. */
  async applyStatus(input: {
    orgId: string;
    phoneNumberId: string;
    messageId: string;
    sid: string;
    status: string;
    errorCode: number | null;
  }): Promise<"applied" | "ignored"> {
    const next = smsStateForTwilioStatus(input.status);
    if (!next) return "ignored";
    return this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(smsMessages).where(and(
        eq(smsMessages.orgId, input.orgId), eq(smsMessages.id, input.messageId),
        eq(smsMessages.phoneNumberId, input.phoneNumberId), eq(smsMessages.direction, "outbound"),
      )).limit(1).for("update");
      // A report naming another message's SID is not about this one.
      if (!row || (row.providerMessageId !== null && row.providerMessageId !== input.sid)) return "ignored";
      const further = RANK[next] > RANK[row.state] || (row.state === "outcome_unknown" && RANK[next] >= 1);
      const learnsSid = row.providerMessageId === null;
      if (!further && !learnsSid) return "ignored";
      const failed = next === "failed" || next === "undelivered";
      const [updated] = await tx.update(smsMessages).set({
        ...(learnsSid ? { providerMessageId: input.sid } : {}),
        ...(further ? {
          state: next,
          ...(failed ? { failureCode: smsFailureCode(input.errorCode, "delivery"), carrierErrorCode: input.errorCode } : {}),
          ...(next === "sent" || next === "delivered" ? { sentAt: row.sentAt ?? sql`clock_timestamp()` } : {}),
          ...(next === "delivered" ? { deliveredAt: sql`clock_timestamp()` } : {}),
        } : {}),
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(smsMessages.id, row.id)).returning();
      if (input.errorCode === 21610) await this.recordConsentTx(tx, row.orgId, row.counterpartNumber, "opted_out", "STOP", "carrier_refusal", row.id);
      if (further) await this.emitStatusTx(tx, updated!);
      return "applied";
    });
  }

  /** An inbound text to one of this organization's numbers. Opt-out keywords update consent. */
  async receive(input: {
    orgId: string;
    phoneNumberId: string;
    acalysNumber: string;
    sid: string;
    from: string;
    body: string;
  }): Promise<"recorded" | "duplicate"> {
    return this.database.db.transaction(async (tx) => {
      const inserted = await tx.insert(smsMessages).values({
        id: newId("smsMessage"),
        orgId: input.orgId,
        phoneNumberId: input.phoneNumberId,
        direction: "inbound",
        provider: "twilio",
        providerMessageId: input.sid,
        acalysNumber: input.acalysNumber,
        counterpartNumber: input.from,
        body: input.body.slice(0, 1600),
        state: "received",
        source: "inbound",
      }).onConflictDoNothing().returning();
      const row = inserted[0];
      if (!row) return "duplicate";
      const keyword = smsKeyword(input.body);
      if (keyword?.intent === "opt_out" || keyword?.intent === "opt_in") {
        await this.recordConsentTx(
          tx, input.orgId, input.from, keyword.intent === "opt_out" ? "opted_out" : "opted_in", keyword.keyword, "inbound_keyword", row.id,
        );
      }
      await emitPlatformEvent(tx, {
        orgId: input.orgId,
        type: "sms_message.received",
        aggregateId: row.id,
        payload: { id: row.id, phoneNumberId: row.phoneNumberId, keyword: keyword?.intent ?? null },
      });
      return "recorded";
    });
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

  private async settleSend(
    row: Row,
    result: { kind: "credentials" } | { kind: "sent"; outcome: TwilioSendOutcome },
  ): Promise<Row> {
    return this.database.db.transaction(async (tx) => {
      let change: Partial<typeof smsMessages.$inferInsert>;
      if (result.kind === "credentials") {
        change = { state: "failed", failureCode: "carrier_credentials_unavailable" };
      } else if (result.outcome.kind === "accepted") {
        change = { state: smsStateForTwilioStatus(result.outcome.status) ?? "queued", providerMessageId: result.outcome.sid };
        if (change.state === "failed" || change.state === "undelivered") change.failureCode = "carrier_refused";
      } else if (result.outcome.kind === "refused") {
        change = {
          state: "failed",
          failureCode: smsFailureCode(result.outcome.code, "send"),
          carrierErrorCode: result.outcome.code,
        };
      } else {
        change = { state: "outcome_unknown" };
      }
      // Scoped to `requested`: a delivery report that raced ahead of this answer already said more.
      const [updated] = await tx.update(smsMessages).set({ ...change, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(smsMessages.id, row.id), eq(smsMessages.state, "requested"))).returning();
      if (result.kind === "sent" && result.outcome.kind === "refused" && result.outcome.code === 21610) {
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
      payload: { id: row.id, phoneNumberId: row.phoneNumberId, state: row.state, failureCode: row.failureCode },
    });
  }
}
