import { Controller, HttpCode, Inject, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { CarrierCallFactsService } from "../../telephony/carrier-call-facts.service.js";
import { carrierTrustKey, LiveKitSipIpTrunkService } from "../../telephony/livekit-sip-ip-trunk.service.js";
import type { VonageRoute } from "../../telephony/providers/vonage/vonage-webhook.adapter.js";
import { CarrierEventLedgerService } from "./carrier-event-ledger.service.js";
import { CARRIER_WEBHOOK_MAX_BODY_BYTES, carrierRawBody } from "./carrier-webhook-body.js";
import { CarrierWebhookService, type ApplicationEventAuthenticationResult } from "./carrier-webhook.service.js";
import { InboundCallbackService } from "./inbound-callback.service.js";
import { InboundIngressService } from "./inbound-ingress.service.js";
import {
  INBOUND_TELEPHONY_TRANSPORT, type InboundTelephonyTransport,
} from "./inbound-telephony-transport.js";
import { vonageAnswerNcco } from "./vonage-inbound.ncco.js";
import { vonageForwardNcco } from "./inbound-forward.js";

type Authenticated = Extract<ApplicationEventAuthenticationResult, { kind: "authenticated" }>;

/**
 * Where Vonage reaches Acalys: the answer, event and connect-leg event URLs of the Voice
 * application Acalys owns in the customer's account.
 *
 * Every request carries a JWT signed with the account's signature secret and bound to its body
 * (`VonageWebhookAdapter`), so what a request claims is believed once it verifies -- there is no
 * second API confirmation as for an unsigned carrier. A call is identified by its conversation,
 * which the caller's leg and the leg into LiveKit share.
 *
 * Vonage answers a call it cannot get an NCCO for by dropping it, and does not retry an error
 * other than 429, 503 and 504. So a refusal is a 403 (dropped unanswered, never a NCCO that would
 * answer and bill it), and a deferral is a 503 (Vonage retries, then drops).
 *
 * And because NCCO cannot present SIP credentials, a call is answered only while the trunk that
 * trusts Vonage's addresses is ready on the binding the call is carried by.
 */
@Controller("carrier/vonage")
export class VonageCarrierEventsController {
  constructor(
    private readonly carriers: CarrierWebhookService,
    private readonly ingress: InboundIngressService,
    private readonly callbacks: InboundCallbackService,
    private readonly ledger: CarrierEventLedgerService,
    private readonly facts: CarrierCallFactsService,
    private readonly ipTrunks: LiveKitSipIpTrunkService,
    @Inject(INBOUND_TELEPHONY_TRANSPORT) private readonly transport: InboundTelephonyTransport,
  ) {}

  @Post("events/:applicationId/answer")
  @HttpCode(200)
  async answer(@Param("applicationId") applicationId: string, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const authenticated = await this.authenticate(applicationId, "answer", request);
    if (authenticated === "unavailable") return this.unavailable(reply);
    if (authenticated.kind === "rejected") return this.reject(reply);
    if (authenticated.kind === "ignored") return this.ok(reply);
    const event = authenticated.event;
    if (event.kind !== "inbound_call") return this.reject(reply);
    // Rang a number on Acalys' application that is no registration of this account's.
    if (!authenticated.phoneNumberId) return this.refuse(reply);

    // Answering needs the address-trusted trunk; without it LiveKit would refuse the leg. Checked
    // before anything is committed, so an unready trunk leaves no admission behind.
    const trustKey = carrierTrustKey("vonage");
    try {
      const eligible = await this.transport.bindingForNewCall({ phoneNumberId: authenticated.phoneNumberId });
      if (eligible && !(await this.ipTrunks.isReady(eligible.bindingId, trustKey))) return this.unavailable(reply);
    } catch {
      return this.unavailable(reply);
    }

    let recorded;
    try {
      recorded = await this.ledger.record({
        orgId: authenticated.orgId,
        provider: event.provider,
        eventKind: "inbound_call",
        phoneNumberId: authenticated.phoneNumberId,
        providerAccountIdentifier: event.accountIdentifier,
        providerCallId: event.providerCallId,
        evidence: authenticated.evidence,
      });
    } catch {
      return this.unavailable(reply);
    }
    const settle = (outcome: "answer_requested" | "refused" | "deferred") =>
      this.ledger.markProcessed(recorded.id, outcome).catch(() => undefined);

    const decision = await this.ingress.decide({
      provider: event.provider,
      providerCallId: event.providerCallId,
      phoneNumberId: authenticated.phoneNumberId,
      dialled: event.to,
      caller: event.from,
      credential: authenticated.credential,
      canForward: true,
    });
    if (decision.kind === "defer") {
      if (decision.recordable) await settle("deferred");
      return this.unavailable(reply);
    }
    if (decision.kind === "refuse") {
      await settle("refused");
      return this.refuse(reply);
    }
    if (decision.kind === "forward") {
      await settle("refused");
      // Vonage reports numbers without the `+`; the forward must come from this one.
      const dialled = event.to.startsWith("+") ? event.to : `+${event.to}`;
      return this.json(reply, vonageForwardNcco(decision.forward, dialled));
    }
    // The frozen binding decides, not the organization's current one (a retry keeps its room).
    try {
      if (!(await this.ipTrunks.isReady(decision.media.bindingId, trustKey))) return this.unavailable(reply);
    } catch {
      return this.unavailable(reply);
    }
    await settle("answer_requested");
    let dialEventUrl: string;
    try {
      dialEventUrl = this.carriers.canonicalUrl(`/carrier/vonage/events/${applicationId}/dial`);
    } catch {
      return this.unavailable(reply);
    }
    return this.json(reply, vonageAnswerNcco(this.transport.buildAnswer(decision.media), { dialEventUrl, dialledNumber: event.to }));
  }

  /** The caller's leg reported: only its end is acted on (and its price kept). */
  @Post("events/:applicationId/event")
  @HttpCode(200)
  async event(@Param("applicationId") applicationId: string, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    return this.status(applicationId, "event", request, reply);
  }

  /** The leg into LiveKit answered, or failed before it could. */
  @Post("events/:applicationId/dial")
  @HttpCode(200)
  async dial(@Param("applicationId") applicationId: string, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    return this.status(applicationId, "dial", request, reply);
  }

  private async status(applicationId: string, route: "event" | "dial", request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const authenticated = await this.authenticate(applicationId, route, request);
    if (authenticated === "unavailable") return this.unavailable(reply);
    if (authenticated.kind === "rejected") return this.reject(reply);
    if (authenticated.kind === "ignored") return this.ok(reply);
    const event = authenticated.event;
    // A leg of no call Acalys admitted: nothing to settle.
    if (event.kind !== "voice_status" || !authenticated.phoneNumberId) return this.ok(reply);
    try {
      await this.settleStatus(authenticated);
    } catch {
      return this.unavailable(reply);
    }
    return this.ok(reply);
  }

  private async settleStatus(authenticated: Authenticated): Promise<void> {
    const event = authenticated.event;
    if (event.kind !== "voice_status" || !authenticated.phoneNumberId) return;
    const recorded = await this.ledger.record({
      orgId: authenticated.orgId,
      provider: event.provider,
      eventKind: "voice_status",
      phoneNumberId: authenticated.phoneNumberId,
      providerAccountIdentifier: event.accountIdentifier,
      providerCallId: event.providerCallId,
      evidence: authenticated.evidence,
    });
    if (recorded.processed) return;
    const outcome = await this.callbacks.reconcile({
      provider: event.provider,
      providerCallId: event.providerCallId,
      ...event.observation,
    });
    await this.facts.recordCallback(event.provider, event.providerCallId, authenticated.evidence.facts);
    // What this leg cost, kept once per leg; the call's price is settled later as their sum. Kept
    // before the event is marked processed, so a redelivery after a crash still records it.
    if (event.cost) {
      await this.facts.recordCostPart({
        provider: event.provider,
        providerCallId: event.providerCallId,
        providerLegId: event.cost.providerLegId,
        micros: event.cost.micros,
        currency: event.cost.currency,
        billedSeconds: event.cost.billedSeconds,
      });
    }
    await this.ledger.markProcessed(recorded.id, outcome);
  }

  private async authenticate(
    applicationId: string,
    route: VonageRoute,
    request: FastifyRequest,
  ): Promise<ApplicationEventAuthenticationResult | "unavailable"> {
    const raw = carrierRawBody(request);
    if (!raw || raw.length > CARRIER_WEBHOOK_MAX_BODY_BYTES || !/^[a-z0-9_]{1,64}$/.test(applicationId)) {
      return { kind: "rejected" };
    }
    const headers: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      headers[name.toLowerCase()] = typeof value === "string" ? value : undefined;
    }
    try {
      return await this.carriers.authenticateApplicationEvent({
        provider: "vonage",
        applicationId,
        request: { form: "signed_body", rawBody: raw, headers, receivedAt: new Date(), variant: route },
      });
    } catch {
      // Cannot verify at all or could not read: Acalys' failure, not Vonage's.
      return "unavailable";
    }
  }

  private json(reply: FastifyReply, document: unknown): void {
    void reply.status(200).header("content-type", "application/json; charset=utf-8").send(JSON.stringify(document));
  }

  private ok(reply: FastifyReply): void {
    void reply.status(200).header("content-type", "text/plain; charset=utf-8").send("ok");
  }

  /** Not a call to answer: Vonage drops it unanswered, as it does when no NCCO is returned. */
  private refuse(reply: FastifyReply): void {
    void reply.status(403).header("content-type", "text/plain; charset=utf-8").send("refused");
  }

  private reject(reply: FastifyReply): void {
    void reply.status(403).header("content-type", "text/plain; charset=utf-8").send("forbidden");
  }

  private unavailable(reply: FastifyReply): void {
    void reply.status(503).header("content-type", "text/plain; charset=utf-8").send("unavailable");
  }
}
