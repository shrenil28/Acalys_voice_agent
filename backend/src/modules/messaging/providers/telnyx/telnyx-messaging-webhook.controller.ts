import { Controller, HttpCode, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { CARRIER_WEBHOOK_MAX_BODY_BYTES, carrierRawBody } from "../../../calls/inbound/carrier-webhook-body.js";
import { MessagingIngressService } from "../../messaging-ingress.service.js";
import { MessagingService } from "../../messaging.service.js";
import { SmsProviderRegistry } from "../../sms-provider-registry.js";

const BINDING_ID = /^mpb_[0-9a-z]{26}$/;
const ENDPOINT_ID = /^msep_[0-9a-z]{26,32}$/;
const MESSAGE_ID = /^smsm_[0-9a-z]{26}$/;
const PROVIDER = "telnyx";

/**
 * Telnyx's messaging webhooks (SMS phase 3B): inbound texts on the messaging profile Acalys owns in
 * a customer's account, and delivery reports for texts Acalys sent.
 *
 * Only the routes and the raw-body plumbing are Telnyx's here. Verifying (Ed25519 over the exact
 * bytes, a five-minute timestamp window) and parsing are the Telnyx adapter's, through the
 * registry; deciding which sender a text is for is the ingress service's, among the signing
 * account's own senders; recording is the provider-neutral core's. One answer for every
 * authentication failure, so neither route reveals which profiles, senders or messages exist.
 *
 * Telnyx retries a non-2xx three times, then the failover URL (Acalys sets none). A text Acalys
 * could not record is answered 503 so Telnyx retries rather than losing a STOP; a signed event
 * already processed (its id is in the signed body) is answered 200 without being read again.
 */
@Controller("carrier/telnyx")
export class TelnyxMessagingWebhookController {
  constructor(
    private readonly ingress: MessagingIngressService,
    private readonly messaging: MessagingService,
    private readonly providers: SmsProviderRegistry,
  ) {}

  @Post("messaging/:bindingId")
  @HttpCode(200)
  async inbound(@Param("bindingId") bindingId: string, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const raw = carrierRawBody(request);
    if (!raw || raw.length > CARRIER_WEBHOOK_MAX_BODY_BYTES || !BINDING_ID.test(bindingId)) return this.reject(reply);
    const headers = signatureHeaders(request);
    let authenticated;
    try {
      authenticated = await this.ingress.authenticateBinding({ provider: PROVIDER, bindingId, request: { headers, rawBody: raw } });
    } catch {
      // No public base URL, or the database is unreachable: ours to fix, so Telnyx retries.
      return this.unavailable(reply);
    }
    if (!authenticated) return this.reject(reply);
    try {
      const adapter = this.providers.get(PROVIDER);
      const texts = await adapter.parseInboundWebhook({ canonicalUrl: "", headers, rawBody: raw });
      for (const text of texts) {
        if (text.providerEventId && await this.ingress.alreadyReceived(PROVIDER, bindingId, text.providerEventId)) continue;
        const endpoint = await this.ingress.endpointForInbound(authenticated, text.to);
        // A text to a number of this account that is no sender of the organization's is acknowledged, not recorded.
        if (endpoint) await this.messaging.receiveInbound(endpoint, text);
        if (text.providerEventId) await this.ingress.recordReceipt(authenticated.orgId, PROVIDER, bindingId, text.providerEventId);
      }
    } catch {
      return this.unavailable(reply);
    }
    return this.ok(reply);
  }

  @Post("sms-status/:endpointId/:messageId")
  @HttpCode(200)
  async status(
    @Param("endpointId") endpointId: string,
    @Param("messageId") messageId: string,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const raw = carrierRawBody(request);
    if (!raw || raw.length > CARRIER_WEBHOOK_MAX_BODY_BYTES || !ENDPOINT_ID.test(endpointId) || !MESSAGE_ID.test(messageId)) {
      return this.reject(reply);
    }
    const headers = signatureHeaders(request);
    const routePath = `/carrier/telnyx/sms-status/${endpointId}/${messageId}`;
    let endpoint;
    try {
      endpoint = await this.ingress.authenticateEndpointDelivery({ provider: PROVIDER, endpointId, routePath, request: { headers, rawBody: raw } });
    } catch {
      return this.unavailable(reply);
    }
    if (!endpoint) return this.reject(reply);
    try {
      const events = await this.providers.get(PROVIDER).parseDeliveryWebhook({ canonicalUrl: "", headers, rawBody: raw });
      for (const event of events) {
        if (event.providerEventId && await this.ingress.alreadyReceived(PROVIDER, endpointId, event.providerEventId)) continue;
        await this.messaging.applyDeliveryEvent({ orgId: endpoint.orgId, endpointId: endpoint.id, messageId, event });
        if (event.providerEventId) await this.ingress.recordReceipt(endpoint.orgId, PROVIDER, endpointId, event.providerEventId);
      }
    } catch {
      return this.unavailable(reply);
    }
    return this.ok(reply);
  }

  private reject(reply: FastifyReply): void {
    void reply.status(403).header("cache-control", "no-store").send();
  }

  private unavailable(reply: FastifyReply): void {
    void reply.status(503).header("cache-control", "no-store").send();
  }

  private ok(reply: FastifyReply): void {
    void reply.status(200).header("cache-control", "no-store").send();
  }
}

/** Only the two headers Telnyx signs with; nothing else from the request reaches the adapter. */
function signatureHeaders(request: FastifyRequest): Record<string, string | undefined> {
  const pick = (name: string) => {
    const value = request.headers[name];
    return typeof value === "string" ? value : undefined;
  };
  return { "telnyx-signature-ed25519": pick("telnyx-signature-ed25519"), "telnyx-timestamp": pick("telnyx-timestamp") };
}
