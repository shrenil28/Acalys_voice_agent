import { Controller, HttpCode, Inject, Logger, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { CarrierWebhookEventKind } from "../../telephony/providers/carrier-webhook-adapter.js";
import { CLOUDONIX_DIAL_ACTION_VARIANT } from "../../telephony/providers/cloudonix/cloudonix-webhook.adapter.js";
import { CarrierEventLedgerService } from "./carrier-event-ledger.service.js";
import { carrierRawBody, parseCarrierForm, parseCarrierJsonScalars } from "./carrier-webhook-body.js";
import { CarrierWebhookService, type ApplicationEventAuthenticationResult } from "./carrier-webhook.service.js";
import { cloudonixAnswerDocument, cloudonixRefusalDocument } from "./cloudonix-inbound.cxml.js";
import { cloudonixForwardDocument } from "./inbound-forward.js";
import { InboundCallbackService } from "./inbound-callback.service.js";
import { InboundIngressService } from "./inbound-ingress.service.js";
import {
  INBOUND_TELEPHONY_TRANSPORT, type InboundTelephonyTransport,
} from "./inbound-telephony-transport.js";

type Authenticated = Extract<ApplicationEventAuthenticationResult, { kind: "authenticated" }>;
type Route = "answer" | "dial";

/**
 * Where Cloudonix reaches Acalys: the URL of the CXML voice application Acalys owns on the
 * customer's domain, and the `<Dial action>` of each answer.
 *
 * Cloudonix signs nothing, so nothing here is believed until Cloudonix's own session record --
 * read with the account's key -- confirms the call the request names is on this domain and is
 * executing this application (see `CloudonixWebhookAdapter`). Only then is a decision committed
 * or a room address released.
 *
 * Every answer is CXML, including the unhappy ones: a refusal or a deferral is a `<Reject>`,
 * whose SIP outcome Cloudonix documents, rather than an HTTP error whose handling it does not.
 */
@Controller("carrier/cloudonix")
export class CloudonixCarrierEventsController {
  private readonly logger = new Logger(CloudonixCarrierEventsController.name);

  constructor(
    private readonly carriers: CarrierWebhookService,
    private readonly ingress: InboundIngressService,
    private readonly callbacks: InboundCallbackService,
    private readonly ledger: CarrierEventLedgerService,
    @Inject(INBOUND_TELEPHONY_TRANSPORT) private readonly transport: InboundTelephonyTransport,
  ) {}

  @Post("events/:applicationId/answer")
  @HttpCode(200)
  async answer(@Param("applicationId") applicationId: string, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const authenticated = await this.authenticate(applicationId, "answer", "inbound_call", request);
    // Unconfirmable right now: the caller hears a congestion reject rather than silence.
    if (authenticated === "unavailable") return this.cxml(reply, cloudonixRefusalDocument("temporary_failure"));
    if (authenticated.kind === "rejected") return this.reject(reply);
    // Genuine, but not a call to admit (a subscriber's or the API's call, or one already over).
    if (authenticated.kind === "ignored") return this.cxml(reply, cloudonixRefusalDocument("reject"));
    const event = authenticated.event;
    if (event.kind !== "inbound_call") return this.reject(reply);
    // A DNID on Acalys' application that is no registration of this account's.
    if (!authenticated.phoneNumberId) return this.cxml(reply, cloudonixRefusalDocument("reject"));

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
      return this.cxml(reply, cloudonixRefusalDocument("temporary_failure"));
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
      return this.cxml(reply, cloudonixRefusalDocument("temporary_failure"));
    }
    if (decision.kind === "refuse") {
      await settle("refused");
      return this.cxml(reply, cloudonixRefusalDocument(decision.disposition));
    }
    if (decision.kind === "forward") {
      await settle("refused");
      return this.cxml(reply, cloudonixForwardDocument(decision.forward));
    }
    let dialActionUrl: string;
    try {
      dialActionUrl = this.carriers.canonicalUrl(`/carrier/cloudonix/events/${applicationId}/dial`);
    } catch {
      return this.cxml(reply, cloudonixRefusalDocument("temporary_failure"));
    }
    await settle("answer_requested");
    return this.cxml(reply, cloudonixAnswerDocument(this.transport.buildAnswer(decision.media), { dialActionUrl }));
  }

  /** The leg into LiveKit connected and ended, or failed before it could. */
  @Post("events/:applicationId/dial")
  @HttpCode(200)
  async dial(@Param("applicationId") applicationId: string, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const authenticated = await this.authenticate(applicationId, "dial", "voice_status", request);
    if (authenticated === "unavailable") return this.unavailable(reply);
    if (authenticated.kind === "rejected") return this.reject(reply);
    // Nothing follows the <Dial>: the call is over whatever this reported.
    if (authenticated.kind === "ignored") return this.hangup(reply);
    try {
      await this.settleStatus(authenticated);
    } catch {
      return this.unavailable(reply);
    }
    return this.hangup(reply);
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
    await this.ledger.markProcessed(recorded.id, outcome);
  }

  private async authenticate(
    applicationId: string,
    route: Route,
    eventKind: CarrierWebhookEventKind,
    request: FastifyRequest,
  ): Promise<ApplicationEventAuthenticationResult | "unavailable"> {
    if (!/^[a-z0-9_]{1,64}$/.test(applicationId)) return { kind: "rejected" };
    const raw = carrierRawBody(request);
    const contentType = String(request.headers["content-type"] ?? "").toLowerCase();
    const params = contentType.startsWith("application/json") ? parseCarrierJsonScalars(raw) : parseCarrierForm(raw);
    if (!params) return { kind: "rejected" };
    const headers: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      headers[name.toLowerCase()] = typeof value === "string" ? value : undefined;
    }
    try {
      return await this.carriers.authenticateApplicationEvent({
        provider: "cloudonix",
        applicationId,
        request: {
          form: "api_confirmed",
          eventKind,
          // The application's own URL, which the session must be executing, whichever route this is.
          applicationUrl: this.carriers.canonicalUrl(`/carrier/cloudonix/events/${applicationId}/answer`),
          params,
          headers,
          ...(route === "dial" ? { variant: CLOUDONIX_DIAL_ACTION_VARIANT } : {}),
        },
      });
    } catch {
      // No public base URL, or Cloudonix could not be asked: Acalys' failure, not theirs.
      this.logger.warn({ event: "cloudonix_request_unconfirmable", component: "cloudonix_carrier_events", route });
      return "unavailable";
    }
  }

  private cxml(reply: FastifyReply, document: string): void {
    void reply.status(200).header("content-type", "application/xml; charset=utf-8").send(document);
  }

  private hangup(reply: FastifyReply): void {
    this.cxml(reply, '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  }

  private reject(reply: FastifyReply): void {
    void reply.status(403).header("content-type", "text/plain; charset=utf-8").send("forbidden");
  }

  private unavailable(reply: FastifyReply): void {
    void reply.status(503).header("content-type", "text/plain; charset=utf-8").send("unavailable");
  }
}
