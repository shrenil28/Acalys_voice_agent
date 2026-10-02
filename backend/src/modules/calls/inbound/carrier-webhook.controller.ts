import { Controller, Headers, HttpCode, Inject, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { InboundIngressService } from "./inbound-ingress.service.js";
import { CarrierWebhookService } from "./carrier-webhook.service.js";
import { twilioAnswerDocument, twilioRefusalDocument, twilioTransferDocument } from "./twilio-inbound.adapter.js";
import { twilioForwardDocument } from "./inbound-forward.js";
import {
  INBOUND_TELEPHONY_TRANSPORT, type InboundTelephonyTransport,
} from "./inbound-telephony-transport.js";
import { InboundCallbackService } from "./inbound-callback.service.js";
import { CarrierEventLedgerService } from "./carrier-event-ledger.service.js";
import { CarrierCallFactsService } from "../../telephony/carrier-call-facts.service.js";
import { CallTransferService } from "../../telephony/transfer/call-transfer.service.js";
import { carrierRawBody, parseCarrierForm } from "./carrier-webhook-body.js";

/**
 * Where a carrier reaches Acalys.
 *
 * Carries no session guard, deliberately: a carrier has no Acalys session and never will. It is
 * not unauthenticated -- a request is trusted only once its carrier signature verifies, which
 * is a stronger check than a cookie because it proves the account, not merely a logged-in user. That check runs before any
 * durable write, so a forged webhook leaves nothing behind -- no admission row, no Call, no
 * event. On a system that bills per call, a record of a call that never happened IS the damage.
 *
 * ## The response is a call-control instruction
 *
 * Twilio answers by what this returns. That makes every response here a decision about whether
 * a customer is charged, which is why the answering path commits `answer_requested` BEFORE the
 * body is produced, and why `answered` is never written here at all -- this process cannot know
 * whether its own response arrived.
 */
@Controller("carrier/twilio")
export class CarrierWebhookController {
  constructor(
    private readonly carriers: CarrierWebhookService,
    private readonly ingress: InboundIngressService,
    private readonly callbacks: InboundCallbackService,
    private readonly ledger: CarrierEventLedgerService,
    private readonly facts: CarrierCallFactsService,
    private readonly transfers: CallTransferService,
    @Inject(INBOUND_TELEPHONY_TRANSPORT) private readonly transport: InboundTelephonyTransport,
  ) {}

  /**
   * An inbound voice call on one registration.
   *
   * The registration is named by the PATH -- an identifier Acalys wrote into the carrier's
   * configuration -- so which credential verifies this request never depends on a field the
   * caller controls.
   */
  @Post("voice/:phoneNumberId")
  @HttpCode(200)
  async voice(
    @Param("phoneNumberId") phoneNumberId: string,
    @Headers("x-twilio-signature") signature: string | undefined,
    @Headers("i-twilio-idempotency-token") deliveryId: string | undefined,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const params = parseCarrierForm(carrierRawBody(request));
    if (!params) return this.reject(reply);

    let authenticated;
    try {
      authenticated = await this.carriers.authenticate({
        provider: "twilio",
        eventKind: "inbound_call",
        phoneNumberId,
        routePath: `/carrier/twilio/voice/${phoneNumberId}`,
        signature: signature ?? "",
        params,
      });
    } catch {
      // This deployment cannot verify signatures at all -- a missing public base URL. Answering
      // 403 would blame the carrier for our misconfiguration and send an operator hunting an
      // attack that is not happening.
      return this.unavailable(reply);
    }
    // One response for every authentication failure. A different status or body for "unknown
    // number" would tell an unauthenticated caller which numbers this deployment serves.
    if (authenticated.kind === "rejected" || authenticated.event.kind !== "inbound_call") {
      return this.reject(reply);
    }
    const event = authenticated.event;

    /**
     * Into the ledger first, now that the request is proven. A redelivery of a call already
     * answered is still answered again below -- the carrier is waiting for an instruction, and
     * admission replays the one it committed -- so the ledger only counts it.
     */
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
        deliveryId: deliveryId ?? null,
      });
    } catch {
      return this.unavailable(reply);
    }
    const settle = (outcome: "answer_requested" | "refused" | "deferred") =>
      this.ledger.markProcessed(recorded.id, outcome).catch(() => undefined);

    /**
     * The decision itself -- transport, binding (frozen for a retry, current for a new call),
     * admission, and the room committed with `answer_requested` -- is carrier-neutral and lives
     * in the ingress service; what Twilio needs is how each outcome is said back.
     *
     * A deferral answers 503 with no TwiML, so Twilio applies the retry policy configured on
     * the number: nothing was decided, and a later delivery replays whatever was committed.
     */
    const decision = await this.ingress.decide({
      provider: event.provider,
      providerCallId: event.providerCallId,
      phoneNumberId,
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
      return this.twiml(reply, twilioRefusalDocument(decision.disposition));
    }
    if (decision.kind === "forward") {
      await settle("refused");
      return this.twiml(reply, twilioForwardDocument(decision.forward));
    }
    await settle("answer_requested");
    return this.twiml(reply, twilioAnswerDocument(this.transport.buildAnswer(decision.media), {
      referUrl: this.carriers.canonicalUrl(`/carrier/twilio/refer/${phoneNumberId}`),
    }));
  }

  /**
   * Twilio's status callback for a call on one registration.
   *
   * Held to the SAME signature standard as the voice webhook, and for a sharper reason: this
   * endpoint is the only thing that can write `answered`. An unauthenticated version would let
   * anyone forge a connected call and walk straight past the state machine the voice path
   * exists to protect.
   *
   * Returns 204 whatever the settlement. A carrier is reporting, not asking, and telling it
   * whether its callback changed anything would leak the call's internal state to whoever can
   * reach the endpoint.
   */
  @Post("status/:phoneNumberId")
  @HttpCode(204)
  async status(
    @Param("phoneNumberId") phoneNumberId: string,
    @Headers("x-twilio-signature") signature: string | undefined,
    @Headers("i-twilio-idempotency-token") deliveryId: string | undefined,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const params = parseCarrierForm(carrierRawBody(request));
    if (!params) return this.reject(reply);

    let authenticated;
    try {
      authenticated = await this.carriers.authenticate({
        provider: "twilio",
        eventKind: "voice_status",
        phoneNumberId,
        routePath: `/carrier/twilio/status/${phoneNumberId}`,
        signature: signature ?? "",
        params,
      });
    } catch {
      return this.unavailable(reply);
    }
    if (authenticated.kind === "rejected" || authenticated.event.kind !== "voice_status") {
      return this.reject(reply);
    }
    const event = authenticated.event;
    try {
      const recorded = await this.ledger.record({
        orgId: authenticated.orgId,
        provider: event.provider,
        eventKind: "voice_status",
        phoneNumberId: authenticated.phoneNumberId,
        providerAccountIdentifier: event.accountIdentifier,
        providerCallId: event.providerCallId,
        evidence: authenticated.evidence,
        deliveryId: deliveryId ?? null,
      });
      // A redelivery of an event already applied is counted, never applied twice.
      if (!recorded.processed) {
        const superseded = await this.ledger.supersededBy(
          event.provider, event.providerCallId, authenticated.evidence.sequence,
        );
        const outcome = superseded
          ? "stale" as const
          : await this.callbacks.reconcile({
            provider: event.provider,
            providerCallId: event.providerCallId,
            ...event.observation,
          });
        // What the callback says about the call (duration, SIP code, answered-by) -- unless a
        // later event already superseded it.
        if (!superseded) await this.facts.recordCallback(event.provider, event.providerCallId, authenticated.evidence.facts);
        await this.ledger.markProcessed(recorded.id, outcome);
      }
    } catch {
      return this.unavailable(reply);
    }

    void reply.status(204).send();
  }

  /**
   * Twilio asking what to do with a SIP REFER sent on an inbound call's media leg.
   *
   * Held to the same signature standard as the other routes. A destination is returned only for
   * a transfer Acalys committed for that very call and is placing now, whose destination is
   * exactly the REFER's target; for anything else there is no TwiML at all, so Twilio declines
   * the REFER and the caller stays where they are. Returning a document for an unrecognised
   * REFER would let whoever can make the media leg send one route the caller anywhere.
   */
  @Post("refer/:phoneNumberId")
  @HttpCode(200)
  async refer(
    @Param("phoneNumberId") phoneNumberId: string,
    @Headers("x-twilio-signature") signature: string | undefined,
    @Headers("i-twilio-idempotency-token") deliveryId: string | undefined,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const params = parseCarrierForm(carrierRawBody(request));
    if (!params) return this.reject(reply);
    let authenticated;
    try {
      authenticated = await this.carriers.authenticate({
        provider: "twilio",
        eventKind: "call_refer",
        phoneNumberId,
        routePath: `/carrier/twilio/refer/${phoneNumberId}`,
        signature: signature ?? "",
        params,
      });
    } catch {
      return this.unavailable(reply);
    }
    if (authenticated.kind === "rejected" || authenticated.event.kind !== "call_refer") return this.reject(reply);
    const event = authenticated.event;
    let destination;
    try {
      const recorded = await this.ledger.record({
        orgId: authenticated.orgId,
        provider: event.provider,
        eventKind: "call_refer",
        phoneNumberId: authenticated.phoneNumberId,
        providerAccountIdentifier: event.accountIdentifier,
        providerCallId: event.providerCallId,
        evidence: authenticated.evidence,
        deliveryId: deliveryId ?? null,
      });
      destination = await this.transfers.referInstruction({
        provider: event.provider,
        providerCallIds: [event.providerCallId, ...(event.parentProviderCallId ? [event.parentProviderCallId] : [])],
        target: event.target,
      });
      await this.ledger.markProcessed(recorded.id, destination ? "transfer_accepted" : "transfer_declined");
    } catch {
      return this.unavailable(reply);
    }
    if (!destination) return this.reject(reply);
    return this.twiml(reply, twilioTransferDocument(destination));
  }

  private twiml(reply: FastifyReply, document: string): void {
    void reply.status(200).header("content-type", "text/xml; charset=utf-8").send(document);
  }

  /** A refusal that carries no reason. The caller learns nothing about why. */
  private reject(reply: FastifyReply): void {
    void reply.status(403).header("content-type", "text/plain; charset=utf-8").send("forbidden");
  }

  /**
   * Acalys could not decide.
   *
   * No TwiML: a failure of ours is not a call-control instruction, and returning one would
   * claim a decision had been reached. 503 is the carrier's cue to apply the retry policy
   * configured on the number -- which is configured deliberately rather than assumed, because
   * Twilio's default retry behaviour is not "retry every 5xx".
   */
  private unavailable(reply: FastifyReply): void {
    void reply.status(503).header("content-type", "text/plain; charset=utf-8").send("unavailable");
  }
}
