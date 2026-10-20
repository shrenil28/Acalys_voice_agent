import { Controller, HttpCode, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { CarrierCallFactsService } from "../../telephony/carrier-call-facts.service.js";
import { CarrierEventLedgerService } from "./carrier-event-ledger.service.js";
import { CARRIER_WEBHOOK_MAX_BODY_BYTES, carrierRawBody } from "./carrier-webhook-body.js";
import { CarrierWebhookService, type ApplicationEventAuthenticationResult } from "./carrier-webhook.service.js";
import { InboundCallbackService } from "./inbound-callback.service.js";
import { InboundIngressService } from "./inbound-ingress.service.js";
import { TelnyxCallControlService } from "../../telephony/telnyx-call-control.service.js";

type Authenticated = Extract<ApplicationEventAuthenticationResult, { kind: "authenticated" }>;

/**
 * Where Telnyx reaches Acalys: every event of one Call Control application Acalys owns.
 *
 * The same boundary as the Twilio routes -- no session, nothing written before the Ed25519
 * signature verifies against the account the route's application belongs to -- with one
 * difference in how a call is answered. Telnyx is not waiting on this response for an
 * instruction; it waits for a COMMAND. So the decision is committed, the command sent, and the
 * event acknowledged with 200 whatever the command's fate: a connect command that did not land
 * is re-sent by the recovery sweep, and answering non-200 would only send the event to a
 * failover URL the application deliberately does not have.
 */
@Controller("carrier/telnyx")
export class TelnyxCarrierEventsController {
  constructor(
    private readonly carriers: CarrierWebhookService,
    private readonly ingress: InboundIngressService,
    private readonly telnyx: TelnyxCallControlService,
    private readonly callbacks: InboundCallbackService,
    private readonly ledger: CarrierEventLedgerService,
    private readonly facts: CarrierCallFactsService,
  ) {}

  @Post("events/:applicationId")
  @HttpCode(200)
  async events(
    @Param("applicationId") applicationId: string,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const raw = carrierRawBody(request);
    if (!raw || raw.length > CARRIER_WEBHOOK_MAX_BODY_BYTES || !/^[a-z0-9_]{1,64}$/.test(applicationId)) {
      return this.reject(reply);
    }
    const headers: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      headers[name.toLowerCase()] = typeof value === "string" ? value : undefined;
    }

    let authenticated: ApplicationEventAuthenticationResult;
    try {
      authenticated = await this.carriers.authenticateApplicationEvent({
        provider: "telnyx",
        applicationId,
        request: { form: "signed_body", rawBody: raw, headers, receivedAt: new Date() },
      });
    } catch {
      return this.unavailable(reply);
    }
    // One response for every authentication failure, so the route is no oracle.
    if (authenticated.kind === "rejected") return this.reject(reply);
    if (authenticated.kind === "ignored") return this.ok(reply);

    try {
      if (authenticated.event.kind === "inbound_call") await this.inbound(authenticated);
      else if (authenticated.event.kind === "call_cost") await this.cost(authenticated);
      else await this.status(authenticated);
    } catch {
      return this.unavailable(reply);
    }
    return this.ok(reply);
  }

  private async inbound(authenticated: Authenticated): Promise<void> {
    const event = authenticated.event;
    if (event.kind !== "inbound_call") return;
    // Rang a number on Acalys' application that is no registration of this account's (deleted
    // while its release is still pending, say). Nothing to admit; the caller hears "not found".
    if (!authenticated.phoneNumberId) {
      await this.telnyx.refuse(authenticated.credentials, event.providerCallId, "not_found");
      return;
    }
    const recorded = await this.ledger.record({
      orgId: authenticated.orgId,
      provider: event.provider,
      eventKind: "inbound_call",
      phoneNumberId: authenticated.phoneNumberId,
      providerAccountIdentifier: event.accountIdentifier,
      providerCallId: event.providerCallId,
      evidence: authenticated.evidence,
    });
    const settle = (outcome: "answer_requested" | "refused" | "deferred") =>
      this.ledger.markProcessed(recorded.id, outcome).catch(() => undefined);

    // A redelivery decides again: admission replays what the first delivery committed, and the
    // command it produces carries the same id, so the call hears it once.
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
      // No carrier retry follows a Telnyx event, so waiting would only ring out the caller at the
      // first-command timeout. Saying "temporarily unavailable" now is the honest answer.
      if (decision.recordable) await settle("deferred");
      await this.telnyx.refuse(authenticated.credentials, event.providerCallId, "temporary_failure");
      return;
    }
    if (decision.kind === "refuse") {
      await settle("refused");
      await this.telnyx.refuse(authenticated.credentials, event.providerCallId, decision.disposition);
      return;
    }
    if (decision.kind === "forward") {
      await settle("refused");
      const forwarded = await this.telnyx.forward(authenticated.credentials, event.providerCallId, decision.forward);
      // A forward Telnyx did not take must not leave the caller ringing out: refuse instead.
      if (forwarded.kind === "unavailable" || forwarded.kind === "refused") {
        await this.telnyx.refuse(authenticated.credentials, event.providerCallId, "reject");
      }
      return;
    }
    await settle("answer_requested");
    await this.telnyx.connect(authenticated.credentials, event.providerCallId, decision.admissionId, decision.media);
  }

  /** Bridged and hangup events settle the call exactly as Twilio's status callbacks do. */
  private async status(authenticated: Authenticated): Promise<void> {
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
    await this.ledger.markProcessed(recorded.id, outcome);
    // Settled as never connected: if the caller's leg is still up (a failed transfer leaves it
    // so), end it. Harmless when it is already gone.
    if (outcome === "settled_not_answered") {
      await this.telnyx.endUnconnected(authenticated.credentials, event.providerCallId).catch(() => undefined);
    }
  }

  /**
   * What one leg of a call cost. Recorded once per leg; the call's price is settled later, as
   * the sum of its legs, once they have all had time to report.
   */
  private async cost(authenticated: Authenticated): Promise<void> {
    const event = authenticated.event;
    if (event.kind !== "call_cost" || !authenticated.phoneNumberId) return;
    const recorded = await this.ledger.record({
      orgId: authenticated.orgId,
      provider: event.provider,
      eventKind: "call_cost",
      phoneNumberId: authenticated.phoneNumberId,
      providerAccountIdentifier: event.accountIdentifier,
      providerCallId: event.providerCallId,
      evidence: authenticated.evidence,
    });
    if (recorded.processed) return;
    const kept = await this.facts.recordCostPart({
      provider: event.provider,
      providerCallId: event.providerCallId,
      providerLegId: event.providerLegId,
      ...event.cost,
    });
    await this.ledger.markProcessed(recorded.id, kept ? "cost_recorded" : "ignored");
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
