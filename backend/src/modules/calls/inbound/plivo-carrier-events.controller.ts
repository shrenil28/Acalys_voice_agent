import { Controller, HttpCode, Inject, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { CarrierCallFactsService } from "../../telephony/carrier-call-facts.service.js";
import type { CarrierWebhookEventKind } from "../../telephony/providers/carrier-webhook-adapter.js";
import { PLIVO_DIAL_CALLBACK_VARIANT } from "../../telephony/providers/plivo/plivo-webhook.adapter.js";
import { CarrierEventLedgerService } from "./carrier-event-ledger.service.js";
import { carrierRawBody, parseCarrierForm } from "./carrier-webhook-body.js";
import { CarrierWebhookService, type ApplicationEventAuthenticationResult } from "./carrier-webhook.service.js";
import { InboundCallbackService } from "./inbound-callback.service.js";
import { InboundIngressService } from "./inbound-ingress.service.js";
import {
  INBOUND_TELEPHONY_TRANSPORT, type InboundTelephonyTransport,
} from "./inbound-telephony-transport.js";
import { plivoAnswerDocument, plivoRefusalDocument } from "./plivo-inbound.xml.js";
import { plivoForwardDocument } from "./inbound-forward.js";

type Authenticated = Extract<ApplicationEventAuthenticationResult, { kind: "authenticated" }>;
type Route = "answer" | "hangup" | "dial";

/**
 * Where Plivo reaches Acalys: the answer, hangup and `<Dial>` callback URLs of the application
 * Acalys owns in the customer's Plivo account.
 *
 * The Twilio model: Plivo waits on the answer URL's response for its instruction, so the
 * decision is committed (`answer_requested` and the frozen room) BEFORE the XML is produced,
 * and `answered` is never written here -- the `<Dial>` callback settles that. Every request is
 * held to the V3 signature over the canonical route and the exact form Plivo sent, before any
 * durable write; every failure to authenticate looks the same.
 */
@Controller("carrier/plivo")
export class PlivoCarrierEventsController {
  constructor(
    private readonly carriers: CarrierWebhookService,
    private readonly ingress: InboundIngressService,
    private readonly callbacks: InboundCallbackService,
    private readonly ledger: CarrierEventLedgerService,
    private readonly facts: CarrierCallFactsService,
    @Inject(INBOUND_TELEPHONY_TRANSPORT) private readonly transport: InboundTelephonyTransport,
  ) {}

  @Post("events/:applicationId/answer")
  @HttpCode(200)
  async answer(@Param("applicationId") applicationId: string, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const authenticated = await this.authenticate(applicationId, "answer", "inbound_call", request);
    if (authenticated === "unavailable") return this.unavailable(reply);
    if (authenticated.kind === "rejected") return this.reject(reply);
    // Genuine, but not a call to admit (one Plivo placed itself): end it without answering.
    if (authenticated.kind === "ignored") return this.xml(reply, plivoRefusalDocument("reject"));
    const event = authenticated.event;
    if (event.kind !== "inbound_call") return this.reject(reply);
    // Rang a number on Acalys' application that is no registration of this account's.
    if (!authenticated.phoneNumberId) return this.xml(reply, plivoRefusalDocument("reject"));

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
      // No decision, so no instruction: Plivo's own failure handling applies.
      if (decision.recordable) await settle("deferred");
      return this.unavailable(reply);
    }
    if (decision.kind === "refuse") {
      await settle("refused");
      return this.xml(reply, plivoRefusalDocument(decision.disposition));
    }
    if (decision.kind === "forward") {
      await settle("refused");
      return this.xml(reply, plivoForwardDocument(decision.forward));
    }
    await settle("answer_requested");
    let dialCallbackUrl: string;
    try {
      dialCallbackUrl = this.carriers.canonicalUrl(`/carrier/plivo/events/${applicationId}/dial`);
    } catch {
      return this.unavailable(reply);
    }
    return this.xml(reply, plivoAnswerDocument(this.transport.buildAnswer(decision.media), { dialCallbackUrl }));
  }

  /** The caller's call ended. */
  @Post("events/:applicationId/hangup")
  @HttpCode(200)
  async hangup(@Param("applicationId") applicationId: string, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    return this.status(applicationId, "hangup", request, reply);
  }

  /** The leg into LiveKit answered, or failed before it could. */
  @Post("events/:applicationId/dial")
  @HttpCode(200)
  async dial(@Param("applicationId") applicationId: string, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    return this.status(applicationId, "dial", request, reply);
  }

  private async status(applicationId: string, route: Route, request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const authenticated = await this.authenticate(applicationId, route, "voice_status", request);
    if (authenticated === "unavailable") return this.unavailable(reply);
    if (authenticated.kind === "rejected") return this.reject(reply);
    if (authenticated.kind === "ignored") return this.ok(reply);
    try {
      await this.settleStatus(authenticated);
    } catch {
      return this.unavailable(reply);
    }
    return this.ok(reply);
  }

  private async settleStatus(authenticated: Authenticated): Promise<void> {
    const event = authenticated.event;
    // A leg of no call Acalys admitted: nothing to settle.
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
    await this.ledger.markProcessed(recorded.id, outcome);
  }

  private async authenticate(
    applicationId: string,
    route: Route,
    eventKind: CarrierWebhookEventKind,
    request: FastifyRequest,
  ): Promise<ApplicationEventAuthenticationResult | "unavailable"> {
    if (!/^[a-z0-9_]{1,64}$/.test(applicationId)) return { kind: "rejected" };
    const params = parseCarrierForm(carrierRawBody(request));
    if (!params) return { kind: "rejected" };
    const headers: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      headers[name.toLowerCase()] = typeof value === "string" ? value : undefined;
    }
    try {
      return await this.carriers.authenticateApplicationEvent({
        provider: "plivo",
        applicationId,
        request: {
          form: "form",
          eventKind,
          canonicalUrl: this.carriers.canonicalUrl(`/carrier/plivo/events/${applicationId}/${route}`),
          signature: headers["x-plivo-signature-v3"] ?? "",
          params,
          headers,
          ...(route === "dial" ? { variant: PLIVO_DIAL_CALLBACK_VARIANT } : {}),
        },
      });
    } catch {
      // Cannot verify at all (no public base URL) or could not read: Acalys' failure, not theirs.
      return "unavailable";
    }
  }

  private xml(reply: FastifyReply, document: string): void {
    void reply.status(200).header("content-type", "application/xml; charset=utf-8").send(document);
  }

  private ok(reply: FastifyReply): void {
    void reply.status(200).header("content-type", "text/plain; charset=utf-8").send("ok");
  }

  private reject(reply: FastifyReply): void {
    void reply.status(403).header("content-type", "text/plain; charset=utf-8").send("forbidden");
  }

  private unavailable(reply: FastifyReply): void {
    void reply.status(503).header("content-type", "text/plain; charset=utf-8").send("unavailable");
  }
}
