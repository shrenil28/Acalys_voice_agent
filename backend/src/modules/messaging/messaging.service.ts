import { randomBytes } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { and, desc, eq, isNull, lt, sql, type SQL } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import {
  calls, messagingPreferenceObservations, phoneNumbers, runtimeSessions, smsMessages, type SmsMessageState,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { sha256, sha256Hex } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { env } from "../../config/env.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { reserveSmsSendTx } from "../telephony/outbound/outbound-calling-policy.js";
import {
  activeEndpointByAddress, endpointById, endpointCapabilities, endpointCountry, endpointCredentials, endpointForNumber, numberSmsCapabilities,
} from "./messaging-endpoints.js";
import {
  markSenderTransportActionTx, recordSenderTransportAcceptedTx, SENDER_TRANSPORT_NOT_READY, senderTransportTx,
} from "./messaging-sender-transport.js";
import { e164Country } from "./sms-capabilities.js";
import type { SmsProviderAdapter } from "./sms-provider-adapter.js";
import { classifyInboundText } from "./compliance/inbound-commands.js";
import type { TemplateUse } from "./compliance/compliance-domain.js";
import { ComplianceRefusal, complianceError, MessagingComplianceService, type OutboundIntent } from "./compliance/messaging-compliance.service.js";
import { MessagingConsentService } from "./compliance/messaging-consent.service.js";
import type { MessagingPurpose } from "./compliance/messaging-purpose.js";
import { ConservativeRevocationDetector, type RevocationDetector } from "./compliance/revocation-detector.js";
import {
  SMS_ERROR, SMS_FAILURE_RECIPIENT_OPTED_OUT, SMS_FAILURE_RECIPIENT_PREFERENCE_BLOCKED,
  type MessagingEndpointRef, type NormalizedDeliveryEvent, type NormalizedDeliveryState, type NormalizedInboundSms,
  type NormalizedSmsFailure, type ProviderSendResult, type SmsRegulatoryParameters,
} from "./sms-domain.js";
import { MessageTemplateRegistry, type RenderedTemplate } from "./message-templates.js";
import { numericCode, rowState, SmsDeliveryService } from "./sms-delivery.service.js";
import { smsSegments } from "./sms-encoding.js";
import { SmsProviderNotImplementedError, SmsProviderRegistry } from "./sms-provider-registry.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Row = typeof smsMessages.$inferSelect;

/** Texts one Call may send through the SMS Tool. */
export const MAX_SMS_PER_CALL = 3;

const TOOL_REFUSALS: Readonly<Record<string, string>> = {
  SMS_RECIPIENT_OPTED_OUT: "sms_recipient_opted_out",
  SMS_RECIPIENT_SUPPRESSED: "sms_recipient_opted_out",
  SMS_CONSENT_REQUIRED: "sms_compliance_blocked",
  SMS_REGISTRATION_REQUIRED: "sms_compliance_blocked",
  SMS_REGISTRATION_PENDING: "sms_compliance_blocked",
  SMS_REGISTRATION_REJECTED: "sms_compliance_blocked",
  SMS_REGISTRATION_SUSPENDED: "sms_compliance_blocked",
  SMS_PURPOSE_UNSUPPORTED: "sms_compliance_blocked",
  SMS_COMPLIANCE_ACTION_REQUIRED: "sms_compliance_blocked",
  SMS_COMPLIANCE_POLICY_UNAVAILABLE: "sms_compliance_blocked",
  SMS_DAILY_CAP_REACHED: "sms_daily_cap_reached",
  OUTBOUND_DESTINATION_NOT_ALLOWED: "sms_destination_not_allowed",
  EMERGENCY_NUMBER_REFUSED: "sms_destination_not_allowed",
  VALIDATION_ERROR: "sms_destination_not_allowed",
};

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

/** What a send carries: a free-form body, or a registered template and the values for its slots. */
export type SmsSendContent =
  | { readonly body: string; readonly template?: undefined }
  | { readonly body?: undefined; readonly template: { readonly id: string; readonly variables: Readonly<Record<string, unknown>> } };

/** Thrown to roll back a preview's transaction. */
class PreviewRollback extends Error {}

/** Thrown inside an admission transaction to roll back a judged send that will not be made. */
class TransportPreflightRefusal extends Error {
  constructor(readonly error: ApiError) {
    super(error.message);
    this.name = "TransportPreflightRefusal";
  }
}

/** What the compliance gate is told of a rendered template: identity and failed slots, never values. */
function templateUse(rendered: RenderedTemplate | null): TemplateUse | null {
  return rendered ? { id: rendered.templateId, version: rendered.templateVersion, problems: rendered.problems } : null;
}

/** The failure code of a text the compliance gate stopped at dispatch, for any reason but opt-out. */
export const SMS_FAILURE_COMPLIANCE_BLOCKED = "compliance_blocked";

/** A text stopped at dispatch because its sender's provider configuration is not verified (SMS phase 4B). */
export const SMS_FAILURE_SENDER_TRANSPORT_NOT_READY = "sender_transport_not_ready";
/** A text stopped at dispatch because its sender's regulated identities are incomplete (SMS phase 4B). */
export const SMS_FAILURE_SENDER_REGISTRATION_INCOMPLETE = "sender_registration_incomplete";
/** The public error for the same, at admission: nothing is committed. */
export const SMS_SENDER_REGISTRATION_INCOMPLETE = "SMS_SENDER_REGISTRATION_INCOMPLETE";

/**
 * SMS on organization endpoints: send, delivery reports, inbound, opt-out (T7 4a/4b, phase 1).
 *
 * The provider-neutral core. It owns policy, persistence and tenants, and knows no provider: an
 * adapter chosen by `SmsProviderRegistry` speaks to the provider and hands back normalized results.
 *
 * ## Sending
 *
 * Every send -- API, SMS Tool, anything later -- goes through `send`, and `send` through the one
 * compliance gate (`MessagingComplianceService`, phase 2): idempotent by the caller's key; the
 * sender resolved and checked; then the compliance decision (suppression, jurisdiction policy,
 * consent, registration) under the recipient's consent lock; then the organization's SMS policy
 * (switch, destination rules, daily cap) under the policy row lock; then committed as `requested`
 * with the decision that allowed it, before the provider is asked. Just before the provider is
 * asked, the gate decides again (dispatch): a STOP or a suspension in between still stops it.
 * Providers cannot be asked to deduplicate a send, so an answer that is lost is `outcome_unknown`
 * and is never sent again; the delivery report, whose URL names the row, settles it.
 *
 * ## Opt-out
 *
 * Per organization and recipient, whatever the provider, in the consent ledger: from inbound
 * STOP/START keywords, plain-words revocations, and a provider refusing a send as unsubscribed
 * (normalized to `recipient_opted_out`). An inbound text's opt-out is applied in the transaction
 * that records it, before anything else can read the text. Moving a sender to another provider,
 * account or endpoint cannot reach someone who said STOP.
 */
@Injectable()
export class MessagingService {
  private readonly detector: RevocationDetector = new ConservativeRevocationDetector();

  constructor(
    private readonly database: Database,
    private readonly credentials: TelephonyCarrierCredentialResolver,
    private readonly providers: SmsProviderRegistry,
    private readonly compliance: MessagingComplianceService,
    private readonly consent: MessagingConsentService,
    private readonly templates: MessageTemplateRegistry,
    private readonly delivery: SmsDeliveryService,
  ) {}

  /**
   * The one way a text reaches a provider. `purpose` comes from the caller's configuration (the
   * API request, a Tool's settings), never from model output; absent, it is `unknown`.
   */
  async send(
    orgId: string,
    input: SmsSendFrom & SmsSendContent & { to: string; purpose?: MessagingPurpose | undefined },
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
    const purpose: MessagingPurpose = input.purpose ?? "unknown";
    // A stated purpose is part of the request; an unstated one is not, so keys issued before
    // purposes existed still replay.
    // A templated send is the template and its values (keys in a fixed order), never a body.
    const content = input.template
      ? { template: input.template.id, variables: Object.fromEntries(Object.entries(input.template.variables).sort(([a], [b]) => (a < b ? -1 : 1))) }
      : input.body;
    const requestHash = sha256Hex(JSON.stringify([
      sender, input.to, content, origin.source, origin.source === "tool" ? origin.callId : null,
      ...(purpose === "unknown" ? [] : [purpose]),
    ]));
    const reference = { origin: origin.source, requestKeyHash: keyHash };

    let committed: { row: Row; replay: boolean; endpoint: MessagingEndpointRef | null; template: TemplateUse | null };
    try {
      committed = await this.database.db.transaction(async (tx) => {
        const replay = await this.replayTx(tx, orgId, keyHash, requestHash);
        if (replay) return { row: replay, replay: true, endpoint: null, template: null };
        const { endpoint, missingTransport } = await this.sendingEndpointTx(tx, orgId, input);
        if (input.to === endpoint.address) {
          throw Errors.validation({ to: "A number cannot text itself." });
        }
        const rendered = input.template
          ? await this.templates.renderTx(tx, { orgId, endpoint, templateId: input.template.id, variables: input.template.variables })
          : null;
        const template = templateUse(rendered);
        // The compliance gate. In the order a sender meets them: the recipient's opt-out first (as
        // before phase 2), then the organization's own SMS policy (switch, destinations, cap), then
        // what the jurisdiction requires (registration, consent, template). A refusal at any step records nothing.
        const intent: OutboundIntent = {
          orgId, endpoint, recipient: input.to, purpose, body: rendered ? rendered.body ?? "" : input.body!, template,
          transportPreflight: missingTransport !== null,
        };
        const verdict = await this.compliance.evaluateTx(tx, intent, "admission");
        if (!verdict.decision.allowed && verdict.decision.code === "RECIPIENT_SUPPRESSED") throw new ComplianceRefusal(verdict, intent);
        await reserveSmsSendTx(tx, { orgId, to: input.to });
        if (!verdict.decision.allowed) throw new ComplianceRefusal(verdict, intent);
        // Judged in full and allowed, but no provider can carry it yet: refused, nothing written.
        if (missingTransport) throw new TransportPreflightRefusal(new ApiError(409, missingTransport.code, missingTransport.message, { provider: endpoint.provider }));
        // A sender whose provider needs regulated identities on every text: they must exist, from
        // the sender's verified records, before anything is committed (they are read again at dispatch).
        if (endpointCapabilities(this.providers, endpoint).regulatoryParameters
          && !(await this.compliance.transportParametersTx(tx, endpoint, template?.id ?? null))) {
          throw new TransportPreflightRefusal(new ApiError(409, SMS_SENDER_REGISTRATION_INCOMPLETE,
            "This sender's registered identities, which its provider must carry on every text, are incomplete. Nothing was sent.", {}));
        }
        // A template that rendered with no body cannot have been allowed; never send an empty text.
        if (rendered && rendered.body === null) throw new ApiError(503, "SMS_COMPLIANCE_POLICY_UNAVAILABLE", "Messaging policy could not be evaluated, so nothing was sent.", {});
        const [row] = await tx.insert(smsMessages).values({
          id: newId("smsMessage"),
          orgId,
          phoneNumberId: endpoint.phoneNumberId,
          endpointId: endpoint.id,
          direction: "outbound",
          provider: endpoint.provider,
          acalysNumber: endpoint.address,
          counterpartNumber: input.to,
          body: intent.body,
          templateId: template?.id ?? null,
          templateVersion: template?.version ?? null,
          renderedBodySha256: rendered?.bodySha256 ?? null,
          state: "requested",
          source: origin.source,
          callId: origin.source === "tool" ? origin.callId : null,
          idempotencyKeyHash: keyHash,
          requestHash,
        }).returning();
        await this.compliance.recordTx(tx, verdict, intent, { ...reference, messageId: row!.id });
        await this.delivery.emitStatusTx(tx, row!);
        return { row: row!, replay: false, endpoint, template };
      });
    } catch (error) {
      if (error instanceof ComplianceRefusal) throw await this.compliance.refuse(error, { ...reference, messageId: null });
      if (error instanceof TransportPreflightRefusal) throw error.error;
      // Two requests with one key raced: the loser reads what the winner committed.
      if (isPostgresConstraint(error, "23505", "sms_messages_idempotency_idx")) {
        const replay = await this.database.db.transaction((tx) => this.replayTx(tx, orgId, keyHash, requestHash));
        if (replay) return presentSmsMessage(replay);
      }
      throw error;
    }
    if (committed.replay || !committed.endpoint) return presentSmsMessage(committed.row);

    const { row, endpoint, template } = committed;
    // Dispatch: decided again, from the endpoint as it is now. Whatever changed since admission --
    // a STOP, the sender turned off, a registration suspended -- stops the text here, unsent.
    const adapter = this.providers.get(endpoint.provider);
    const dispatch = await this.dispatchGate(row, endpoint, purpose, row.body!, template, reference.origin, adapter);
    if ("stopped" in dispatch) return presentSmsMessage(dispatch.stopped);
    const credentials = await endpointCredentials(this.database.db, this.credentials, adapter, endpoint);
    if (credentials === null) return presentSmsMessage(await this.settleSend(row, { type: "credentials" }));
    const callbackPath = adapter.deliveryCallbackPath(endpoint, row.id, dispatch.callbackToken ?? undefined);
    let outcome: ProviderSendResult;
    try {
      outcome = await adapter.send({
        credentials: credentials ?? null,
        from: { kind: endpoint.kind, address: endpoint.address, providerResourceId: endpoint.providerResourceId },
        to: row.counterpartNumber,
        body: row.body!,
        statusCallbackUrl: callbackPath ? `${base}${callbackPath}` : null,
        // Only for a sender whose capabilities need them: every other send is exactly as before.
        ...(dispatch.regulatory ? { regulatory: dispatch.regulatory } : {}),
      });
    } catch {
      outcome = { type: "outcome_unknown" };
    }
    return presentSmsMessage(await this.settleSend(row, outcome));
  }

  /**
   * A send, judged in full and rolled back (SMS phase 4A): the rendered body, its encoding and
   * segments, the compliance decision, the organization's SMS policy, and whether a provider can
   * carry it -- with nothing sent, reserved or recorded. Template values are the caller's own and
   * come back only in the rendered body; failed slots are named by key and code, never by value.
   */
  async preview(orgId: string, input: SmsSendFrom & SmsSendContent & { to: string; purpose?: MessagingPurpose | undefined }) {
    const purpose: MessagingPurpose = input.purpose ?? "unknown";
    let result: unknown = null;
    try {
      await this.database.db.transaction(async (tx) => {
        const { endpoint, missingTransport } = await this.sendingEndpointTx(tx, orgId, input);
        if (input.to === endpoint.address) throw Errors.validation({ to: "A number cannot text itself." });
        const rendered = input.template
          ? await this.templates.renderTx(tx, { orgId, endpoint, templateId: input.template.id, variables: input.template.variables })
          : null;
        const template = templateUse(rendered);
        const body = rendered ? rendered.body : input.body!;
        const intent: OutboundIntent = {
          orgId, endpoint, recipient: input.to, purpose, body: body ?? "", template, transportPreflight: missingTransport !== null,
        };
        const verdict = await this.compliance.evaluateTx(tx, intent, "admission");
        let organizationPolicy: { allowed: boolean; code: string | null } = { allowed: true, code: null };
        try {
          await reserveSmsSendTx(tx, { orgId, to: input.to });
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          organizationPolicy = { allowed: false, code: error.code };
        }
        const refusal = verdict.decision.allowed ? null : complianceError(verdict.decision, null);
        result = {
          sent: false,
          endpointId: endpoint.id,
          to: input.to,
          template: rendered ? { id: rendered.templateId, version: rendered.templateVersion } : null,
          body,
          bodySha256: rendered ? rendered.bodySha256 : sha256Hex(input.body!),
          encoding: body === null ? null : smsSegments(body),
          variableProblems: rendered ? rendered.problems : [],
          compliance: {
            allowed: verdict.decision.allowed,
            decision: verdict.decision.code,
            error: refusal ? { code: refusal.code, details: refusal.details } : null,
            policy: verdict.decision.policy,
            reasons: verdict.decision.reasons.map((reason) => reason.code),
            remediation: verdict.decision.remediation.map((item) => item.action),
          },
          organizationPolicy,
          transport: missingTransport ? { available: false, code: missingTransport.code } : { available: true, code: null },
        };
        // Nothing a preview did may persist: the reservation and anything else roll back.
        throw new PreviewRollback();
      });
    } catch (error) {
      if (!(error instanceof PreviewRollback)) throw error;
    }
    return result;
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
      if (error instanceof ApiError && Array.isArray(error.details.remediation) && error.details.remediation.includes("use_registered_template")) {
        // A free-form text where only a registered template may go: the model never writes such a body.
        return { kind: "failed", code: "sms_template_required" };
      }
      const code = error instanceof ApiError ? TOOL_REFUSALS[error.code] : undefined;
      return { kind: "failed", code: code ?? "sms_not_available" };
    }
    if (message.state === "outcome_unknown") return { kind: "failed", code: "sms_outcome_unknown" };
    if (message.state === "failed" || message.state === "undelivered") {
      if (message.failureCode === SMS_FAILURE_RECIPIENT_OPTED_OUT) return { kind: "failed", code: "sms_recipient_opted_out" };
      return { kind: "failed", code: message.failureCode === SMS_FAILURE_COMPLIANCE_BLOCKED ? "sms_compliance_blocked" : "sms_failed" };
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

  /** A verified, normalized delivery report (see `SmsDeliveryService.applyDeliveryEvent`). */
  applyDeliveryEvent(input: Parameters<SmsDeliveryService["applyDeliveryEvent"]>[0]): Promise<"applied" | "ignored"> {
    return this.delivery.applyDeliveryEvent(input);
  }

  /**
   * A verified, normalized inbound text to one of this organization's endpoints. Recorded once per
   * provider message id; nothing here replies or runs an Assistant.
   *
   * The fixed order, all in one transaction: record (deduplicated), classify (exact system keywords,
   * then the conservative plain-words detector), apply the opt-out or opt-in to the consent ledger,
   * emit the event. A later consumer of inbound texts -- a future SMS Assistant -- reads them only
   * after this commits, so it can never see a STOP whose suppression has not taken effect. HELP is
   * recognized and reported; no reply is sent. A text that might be a revocation but is not plainly
   * one is recorded for review and changes nothing.
   */
  async receiveInbound(endpoint: MessagingEndpointRef, sms: NormalizedInboundSms): Promise<"recorded" | "duplicate" | "ignored"> {
    // Texts to another address, or through another provider, are not ours.
    if (sms.provider !== endpoint.provider || sms.to !== endpoint.address) return "ignored";
    if (!endpoint.active) {
      // An endpoint that is off records no texts -- but a revocation still counts (a STOP in flight
      // as SMS was turned off). Fail closed: revocations only, never a START, and nothing else.
      await this.recordRevocationToInactive(endpoint, sms);
      return "ignored";
    }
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
      const command = classifyInboundText(sms.text, this.detector, { channel: "sms" });
      const observed = { orgId: endpoint.orgId, recipient: sms.from, endpointId: endpoint.id, sourceMessageId: row.id };
      let consent: "revoked" | "resubscribed" | null = null;
      if (command.kind === "system_keyword" && command.intent !== "help") {
        consent = command.intent === "opt_out" ? "revoked" : "resubscribed";
        await this.consent.recordObservedTx(tx, { ...observed, kind: consent, source: "inbound_keyword", keyword: command.keyword });
      } else if (command.kind === "revocation") {
        consent = "revoked";
        await this.consent.recordObservedTx(tx, {
          ...observed, kind: "revoked", source: "inbound_free_text",
          metadata: { rule: command.detection.rule, detector: `${command.detection.detector.id}@${command.detection.detector.version}` },
        });
      } else if (sms.providerSignal === "opt_out") {
        // The provider's own keyword handling (a custom keyword, its AI detection) read an opt-out
        // that Acalys' classifier did not: the provider has blocked the recipient, and so does the
        // ledger. Only ever toward not texting: a provider's opt-in or help changes nothing.
        consent = "revoked";
        await this.consent.recordObservedTx(tx, { ...observed, kind: "revoked", source: "provider", metadata: { signal: "provider_opt_out" } });
      } else if (command.kind === "uncertain_revocation") {
        // For review only: which rule noticed it, never the text or the number.
        await emitPlatformEvent(tx, {
          orgId: endpoint.orgId,
          type: "sms_message.revocation_uncertain",
          aggregateId: row.id,
          payload: { id: row.id, endpointId: row.endpointId, rule: command.detection.rule, detector: `${command.detection.detector.id}@${command.detection.detector.version}` },
        });
      }
      await emitPlatformEvent(tx, {
        orgId: endpoint.orgId,
        type: "sms_message.received",
        aggregateId: row.id,
        payload: {
          id: row.id, phoneNumberId: row.phoneNumberId, endpointId: row.endpointId,
          keyword: command.kind === "system_keyword" ? command.intent : null, consent,
        },
      });
      return "recorded";
    });
  }

  /**
   * The endpoint a send goes out from, checked in order: it exists and is this organization's, its
   * provider has an adapter and an implemented capability, it is on, and it can send.
   */
  private async sendingEndpointTx(
    tx: Transaction, orgId: string, from: SmsSendFrom,
  ): Promise<{ endpoint: MessagingEndpointRef; missingTransport: { code: string; message: string } | null }> {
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
      return { endpoint, missingTransport: null };
    }
    const endpoint = await endpointById(tx, orgId, from.endpointId);
    if (!endpoint) throw new ApiError(404, SMS_ERROR.endpointNotFound, "No such messaging endpoint in this organization.");
    if (!endpoint.active) throw new ApiError(409, SMS_ERROR.endpointInactive, "This messaging endpoint is not active.");
    const capabilities = endpointCapabilities(this.providers, endpoint);
    if (!this.providers.has(endpoint.provider) || !capabilities.implemented) {
      // A sender whose jurisdiction asks to be judged before any provider can carry it: judged in
      // full, then refused for the missing transport (never sent). Any other: refused here, as always.
      const missingTransport = await this.compliance.missingTransportFor(tx, endpoint);
      if (missingTransport) return { endpoint, missingTransport };
      if (!this.providers.has(endpoint.provider)) throw new SmsProviderNotImplementedError(endpoint.provider);
      throw new ApiError(409, SMS_ERROR.providerUnavailable, "SMS is not available for this endpoint's provider.");
    }
    if (!capabilities.outbound) throw new ApiError(409, SMS_ERROR.outboundUnsupported, "This endpoint cannot send texts.");
    if (capabilities.senderTransport === "verified_configuration" && (await senderTransportTx(tx, orgId, endpoint.id)).status !== "ready") {
      // The provider can carry this kind of sender, but this one's configuration in the account is
      // not verified (or was proven wrong): judged in full, then refused, never sent.
      return { endpoint, missingTransport: { code: SENDER_TRANSPORT_NOT_READY, message: "This sender's delivery setup with its provider is not verified yet. Nothing was sent." } };
    }
    return { endpoint, missingTransport: null };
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
    try {
      return await this.settleSendOnce(row, result);
    } catch (error) {
      // The provider named an id another message already holds (SMS phase 4B: not every provider
      // documents its ids as unique across accounts). The text was accepted, but this answer cannot be
      // recorded against it: it is `outcome_unknown` -- never sent again -- rather than left
      // `requested` behind a server error.
      if (result.type === "accepted" && isPostgresConstraint(error, "23505", "sms_messages_provider_identity_idx")) {
        return this.settleSendOnce(row, { type: "outcome_unknown", reason: "provider_id_conflict" });
      }
      throw error;
    }
  }

  private async settleSendOnce(row: Row, result: ProviderSendResult | { type: "credentials" }): Promise<Row> {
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
      if (result.type === "refused" && result.failure.code === SMS_FAILURE_RECIPIENT_OPTED_OUT) await this.delivery.recordProviderRevocationTx(tx, row);
      if (result.type === "refused") await this.delivery.recordFailureEffectsTx(tx, row, result.failure, row.provider);
      // A no-op for a sender without a transport row.
      if (result.type === "accepted" && row.endpointId) await recordSenderTransportAcceptedTx(tx, row.orgId, row.endpointId);
      if (updated) await this.delivery.emitStatusTx(tx, updated);
      return updated ?? (await tx.select().from(smsMessages).where(eq(smsMessages.id, row.id)).limit(1))[0]!;
    });
  }

  /** A STOP (or a plain request to stop) to an endpoint that is off: the fact, without the message. */
  private async recordRevocationToInactive(endpoint: MessagingEndpointRef, sms: NormalizedInboundSms): Promise<void> {
    const command = classifyInboundText(sms.text, this.detector, { channel: "sms" });
    const keyword = command.kind === "system_keyword" && command.intent === "opt_out" ? command.keyword : null;
    const providerOptOut = keyword === null && command.kind !== "revocation" && sms.providerSignal === "opt_out";
    if (keyword === null && command.kind !== "revocation" && !providerOptOut) return;
    await this.database.db.transaction((tx) => this.consent.recordObservedTx(tx, {
      orgId: endpoint.orgId, recipient: sms.from, kind: "revoked",
      source: keyword ? "inbound_keyword" : providerOptOut ? "provider" : "inbound_free_text", keyword,
      endpointId: endpoint.id, sourceMessageId: null,
      dedupeKey: `inbound-unrecorded:${sms.provider}:${sms.providerMessageId}`,
      metadata: { endpointInactive: true, ...(command.kind === "revocation" ? { rule: command.detection.rule } : {}) },
    }));
  }

  /**
   * The dispatch-time decision, in its own short transaction just before the provider is asked.
   * Refused: the message fails unsent (`recipient_opted_out`, or `compliance_blocked`) with the
   * decision recorded against it. Allowed: nothing is written; the admission decision stands.
   */
  private async dispatchGate(
    row: Row, admitted: MessagingEndpointRef, purpose: MessagingPurpose, body: string, template: TemplateUse | null, origin: "api" | "tool",
    adapter: SmsProviderAdapter,
  ): Promise<{ stopped: Row } | { regulatory: SmsRegulatoryParameters | null; callbackToken: string | null }> {
    return this.database.db.transaction(async (tx) => {
      const endpoint = (await endpointById(tx, row.orgId, admitted.id)) ?? { ...admitted, active: false };
      const intent: OutboundIntent = { orgId: row.orgId, endpoint, recipient: row.counterpartNumber, purpose, body, template };
      const verdict = await this.compliance.evaluateTx(tx, intent, "dispatch");
      const fail = async (failureCode: string) => {
        const [updated] = await tx.update(smsMessages).set({ state: "failed", failureCode, updatedAt: sql`clock_timestamp()` })
          .where(and(eq(smsMessages.id, row.id), eq(smsMessages.state, "requested"))).returning();
        if (updated) await this.delivery.emitStatusTx(tx, updated);
        // Gone entirely (its sender was deleted with its messages): nothing to send, nothing to show but what was admitted.
        return { stopped: updated ?? (await tx.select().from(smsMessages).where(eq(smsMessages.id, row.id)).limit(1))[0] ?? { ...row, state: "failed" as const, failureCode } };
      };
      if (!verdict.decision.allowed) {
        await this.compliance.recordTx(tx, verdict, intent, { origin, messageId: row.id, requestKeyHash: row.idempotencyKeyHash });
        return fail(verdict.decision.code === "RECIPIENT_SUPPRESSED" ? SMS_FAILURE_RECIPIENT_OPTED_OUT : SMS_FAILURE_COMPLIANCE_BLOCKED);
      }
      // Transport, judged again from the sender as it is now: a sender whose configuration was
      // proven wrong or switched off since admission, or whose verified identities are gone, stops
      // here, unsent -- and never goes out through any other provider.
      const capabilities = endpointCapabilities(this.providers, endpoint);
      if (capabilities.senderTransport === "verified_configuration" && (await senderTransportTx(tx, row.orgId, endpoint.id)).status !== "ready") {
        return fail(SMS_FAILURE_SENDER_TRANSPORT_NOT_READY);
      }
      const regulatory = capabilities.regulatoryParameters ? await this.compliance.transportParametersTx(tx, endpoint, template?.id ?? null) : null;
      if (capabilities.regulatoryParameters && regulatory?.scheme !== capabilities.regulatoryParameters) return fail(SMS_FAILURE_SENDER_REGISTRATION_INCOMPLETE);
      // A provider that signs nothing is given a per-message token; only its hash is kept.
      let callbackToken: string | null = null;
      if (adapter.deliveryAuthentication === "message_token") {
        callbackToken = randomBytes(32).toString("base64url");
        await tx.update(smsMessages).set({ deliveryTokenSha256: sha256Hex(callbackToken) }).where(eq(smsMessages.id, row.id));
      }
      return { regulatory, callbackToken };
    });
  }
}
