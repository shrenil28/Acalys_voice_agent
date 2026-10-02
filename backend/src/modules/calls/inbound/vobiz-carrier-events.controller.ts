import { Controller, HttpCode, Inject, Logger, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { CarrierCallFactsService } from "../../telephony/carrier-call-facts.service.js";
import { carrierTrustKey, LiveKitSipIpTrunkService } from "../../telephony/livekit-sip-ip-trunk.service.js";
import type { CarrierWebhookEventKind } from "../../telephony/providers/carrier-webhook-adapter.js";
import { vobizCredentials, type TelephonyProviderCredentials } from "../../telephony/providers/telephony-provider-specs.js";
import { VobizCallsApi, vobizLiveCallMatches, type VobizLiveCallLookup } from "../../telephony/providers/vobiz/vobiz-calls.js";
import { VOBIZ_DIAL_CALLBACK_VARIANT, vobizRequestIsSigned } from "../../telephony/providers/vobiz/vobiz-webhook.adapter.js";
import { CarrierEventLedgerService } from "./carrier-event-ledger.service.js";
import { carrierRawBody, parseCarrierForm } from "./carrier-webhook-body.js";
import { CarrierWebhookService, type ApplicationEventAuthenticationResult } from "./carrier-webhook.service.js";
import { InboundCallbackService } from "./inbound-callback.service.js";
import { InboundIngressService } from "./inbound-ingress.service.js";
import {
  INBOUND_TELEPHONY_TRANSPORT, type InboundTelephonyTransport,
} from "./inbound-telephony-transport.js";
import { vobizAnswerDocument, vobizRefusalDocument } from "./vobiz-inbound.xml.js";
import { vobizForwardDocument } from "./inbound-forward.js";

type Authenticated = Extract<ApplicationEventAuthenticationResult, { kind: "authenticated" }>;
type Route = "answer" | "hangup" | "dial";

/** How the route reads a call from Vobiz. A property so the integration suite can swap it. */
export type VobizLiveCalls = (credentials: TelephonyProviderCredentials) => { liveCall(id: string): Promise<VobizLiveCallLookup> };

/**
 * Where Vobiz reaches Acalys: the answer, hangup and `<Dial>` callback URLs of the application
 * Acalys owns in the customer's Vobiz account.
 *
 * The Plivo model, with one difference that runs through everything: Vobiz's signature covers the
 * URL and a single-use nonce, never the body. The signature and the nonce binding (enforced in
 * `CarrierWebhookService`) prove Vobiz sent THIS request to THIS route; what the form claims is
 * then held against Vobiz's own API wherever acting on a false claim would matter:
 *
 * - answer: the call must be live on this account, inbound, to and from the numbers claimed,
 *   before a decision is committed or any room address is released;
 * - hangup: the call must no longer be live before it is settled as ended.
 *
 * And because Vobiz cannot authenticate to LiveKit, a call is answered only while the trunk that
 * trusts Vobiz's addresses is ready on the binding the call is carried by.
 */
@Controller("carrier/vobiz")
export class VobizCarrierEventsController {
  private readonly logger = new Logger(VobizCarrierEventsController.name);

  liveCalls: VobizLiveCalls = (credentials) => new VobizCallsApi(vobizCredentials(credentials));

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
    const authenticated = await this.authenticate(applicationId, "answer", "inbound_call", request);
    if (authenticated === "unavailable") return this.unavailable(reply);
    if (authenticated.kind === "rejected") return this.reject(reply);
    // Genuine, but not a call to admit (progress, or one Vobiz placed itself): nothing to answer.
    if (authenticated.kind === "ignored") return this.ok(reply);
    const event = authenticated.event;
    // Vobiz may deliver the caller's hangup to the answer URL too.
    if (event.kind === "voice_status") return this.status(authenticated, "hangup", reply);
    if (event.kind !== "inbound_call") return this.reject(reply);
    // Rang a number on Acalys' application that is no registration of this account's.
    if (!authenticated.phoneNumberId) return this.xml(reply, vobizRefusalDocument("reject"));

    // The form is unsigned: the call it names must be the call Vobiz is really asking about.
    const live = await this.liveCall(authenticated, event.providerCallId);
    if (live.kind === "unavailable") return this.unavailable(reply);
    // Gone already (the caller hung up while we were asked): there is nothing left to answer.
    if (live.kind === "not_live") return this.xml(reply, vobizRefusalDocument("reject"));
    if (!vobizLiveCallMatches(live.call, { to: event.to, from: event.from })) {
      this.logger.warn({ event: "vobiz_callback_unconfirmed", component: "vobiz_carrier_events", route: "answer" });
      return this.reject(reply);
    }

    // Answering needs the address-trusted trunk; without it LiveKit would refuse the leg. Checked
    // before anything is committed, so an unready trunk leaves no admission behind.
    const trustKey = carrierTrustKey("vobiz");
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
      return this.xml(reply, vobizRefusalDocument(decision.disposition));
    }
    if (decision.kind === "forward") {
      await settle("refused");
      return this.xml(reply, vobizForwardDocument(decision.forward));
    }
    // The frozen binding decides, not the organization's current one (a retry keeps its room).
    try {
      if (!(await this.ipTrunks.isReady(decision.media.bindingId, trustKey))) return this.unavailable(reply);
    } catch {
      return this.unavailable(reply);
    }
    await settle("answer_requested");
    let dialCallbackUrl: string;
    try {
      dialCallbackUrl = this.carriers.canonicalUrl(`/carrier/vobiz/events/${applicationId}/dial`);
    } catch {
      return this.unavailable(reply);
    }
    return this.xml(reply, vobizAnswerDocument(this.transport.buildAnswer(decision.media), { dialCallbackUrl }));
  }

  /** The caller's call ended. */
  @Post("events/:applicationId/hangup")
  @HttpCode(200)
  async hangup(@Param("applicationId") applicationId: string, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const authenticated = await this.authenticate(applicationId, "hangup", "voice_status", request);
    if (authenticated === "unavailable") return this.unavailable(reply);
    if (authenticated.kind === "rejected") return this.reject(reply);
    if (authenticated.kind === "ignored") return this.ok(reply);
    return this.status(authenticated, "hangup", reply);
  }

  /** The leg into LiveKit answered, or failed before it could. */
  @Post("events/:applicationId/dial")
  @HttpCode(200)
  async dial(@Param("applicationId") applicationId: string, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const authenticated = await this.authenticate(applicationId, "dial", "voice_status", request);
    if (authenticated === "unavailable") return this.unavailable(reply);
    if (authenticated.kind === "rejected") return this.reject(reply);
    if (authenticated.kind === "ignored") return this.ok(reply);
    return this.status(authenticated, "dial", reply);
  }

  private async status(authenticated: Authenticated, route: "hangup" | "dial", reply: FastifyReply): Promise<void> {
    const event = authenticated.event;
    // A leg of no call Acalys admitted: nothing to settle.
    if (event.kind !== "voice_status" || !authenticated.phoneNumberId) return this.ok(reply);
    if (route === "hangup") {
      // Ended only once Vobiz no longer has it live; until then (a race, or a forgery) Vobiz's
      // retry asks again.
      const live = await this.liveCall(authenticated, event.providerCallId);
      if (live.kind !== "not_live") {
        if (live.kind === "live") {
          this.logger.warn({ event: "vobiz_callback_unconfirmed", component: "vobiz_carrier_events", route: "hangup" });
        }
        return this.unavailable(reply);
      }
    }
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
    // Duration and price come later from the call's record, read from Vobiz's account-scoped
    // API; the unsigned form is never the source of what a call cost.
    await this.facts.recordCallback(event.provider, event.providerCallId, authenticated.evidence.facts);
    await this.ledger.markProcessed(recorded.id, outcome);
  }

  private async liveCall(authenticated: Authenticated, providerCallId: string): Promise<VobizLiveCallLookup> {
    try {
      return await this.liveCalls(authenticated.credentials).liveCall(providerCallId);
    } catch {
      return { kind: "unavailable" };
    }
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
    let result: ApplicationEventAuthenticationResult;
    try {
      result = await this.carriers.authenticateApplicationEvent({
        provider: "vobiz",
        applicationId,
        request: {
          form: "form",
          eventKind,
          canonicalUrl: this.carriers.canonicalUrl(`/carrier/vobiz/events/${applicationId}/${route}`),
          signature: headers["x-vobiz-signature-v3"] ?? "",
          params,
          headers,
          ...(route === "dial" ? { variant: VOBIZ_DIAL_CALLBACK_VARIANT } : {}),
        },
      });
    } catch {
      // Cannot verify at all (no public base URL) or could not read: Acalys' failure, not theirs.
      return "unavailable";
    }
    if (result.kind === "rejected" && !vobizRequestIsSigned(headers)) {
      // Vobiz signs only once callback credentials are set in its console: the one refusal an
      // operator can fix from the outside, so it is named. The response is the same as any other.
      this.logger.warn({ event: "vobiz_callback_unsigned", component: "vobiz_carrier_events", route });
    }
    return result;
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
