import { Controller, HttpCode, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { carrierRawBody, parseCarrierForm } from "../../../calls/inbound/carrier-webhook-body.js";
import { MessagingIngressService } from "../../messaging-ingress.service.js";
import { MessagingService } from "../../messaging.service.js";
import { SmsProviderRegistry } from "../../sms-provider-registry.js";

const PROVIDER = "exotel";
/** An Exotel StatusCallback is a dozen short form fields; far smaller than the carrier-wide bound. */
const MAX_BODY_BYTES = 8 * 1024;

/**
 * Exotel's SMS delivery reports (SMS phase 4B): the StatusCallback Acalys names on each send.
 * There is no Exotel inbound SMS route: Acalys implements none, and an India DLT Header cannot
 * receive a reply.
 *
 * Exotel documents no signature, shared secret or authentication for StatusCallback. The URL
 * carries a random per-message token whose hash only the message holds; the ingress service checks
 * it (constant time, the message's own endpoint, provider and lifetime), the adapter checks the
 * report is a bounded Exotel form naming the endpoint's account, and the core accepts it only for
 * that message's Exotel SID and recipient, moving forward only. One answer for every failure, so
 * the route is no oracle. Exotel retries a non-2xx (30 s, 2, 10 and 30 min): a report Acalys could
 * not record is answered 503, an accepted or duplicate one 200.
 */
@Controller("carrier/exotel")
export class ExotelMessagingWebhookController {
  constructor(
    private readonly ingress: MessagingIngressService,
    private readonly messaging: MessagingService,
    private readonly providers: SmsProviderRegistry,
  ) {}

  @Post("sms-status/:endpointId/:messageId/:token")
  @HttpCode(200)
  async status(
    @Param("endpointId") endpointId: string,
    @Param("messageId") messageId: string,
    @Param("token") token: string,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const raw = carrierRawBody(request);
    if (!raw || raw.length > MAX_BODY_BYTES) return this.reject(reply);
    const params = parseCarrierForm(raw);
    if (!params) return this.reject(reply);
    let authenticated;
    try {
      authenticated = await this.ingress.authenticateMessageTokenDelivery({
        provider: PROVIDER, endpointId, messageId, token, request: { headers: {}, params },
        // The token is part of the path, never logged by Acalys; the canonical URL is ours to build.
        routePath: `/carrier/exotel/sms-status/${endpointId}/${messageId}/${token}`,
      });
    } catch {
      // No public base URL, or the database is unreachable: ours to fix, so Exotel retries.
      return void reply.status(503).header("cache-control", "no-store").send();
    }
    if (!authenticated) return this.reject(reply);
    try {
      const events = await this.providers.get(PROVIDER).parseDeliveryWebhook({ canonicalUrl: authenticated.canonicalUrl, headers: {}, params });
      for (const event of events) {
        await this.messaging.applyDeliveryEvent({ orgId: authenticated.endpoint.orgId, endpointId: authenticated.endpoint.id, messageId, event });
      }
    } catch {
      return void reply.status(503).header("cache-control", "no-store").send();
    }
    return void reply.status(200).header("cache-control", "no-store").send();
  }

  private reject(reply: FastifyReply): void {
    void reply.status(403).header("cache-control", "no-store").send();
  }
}
