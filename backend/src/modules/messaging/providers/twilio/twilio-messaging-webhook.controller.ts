import { Controller, Headers, HttpCode, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { carrierRawBody, parseCarrierForm } from "../../../calls/inbound/carrier-webhook-body.js";
import { MessagingIngressService } from "../../messaging-ingress.service.js";
import { MessagingService } from "../../messaging.service.js";
import { SmsProviderRegistry } from "../../sms-provider-registry.js";

const MESSAGE_ID = /^smsm_[0-9a-z]{26}$/;
/** An empty TwiML answer: Acalys records, it does not reply. Twilio's own STOP/HELP replies stand. */
const NO_REPLY = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

/**
 * Twilio's messaging callbacks for numbers with SMS turned on: inbound texts, and delivery
 * reports for texts Acalys sent.
 *
 * Twilio's routes and its TwiML answer are the only Twilio-specific things here. Verifying and
 * parsing are the Twilio adapter's (through the registry); recording is the provider-neutral
 * messaging core's. One answer for every authentication failure, so neither route reveals which
 * numbers or messages exist. The URLs are the ones already configured on customers' numbers.
 */
@Controller("carrier/twilio")
export class TwilioMessagingWebhookController {
  constructor(
    private readonly ingress: MessagingIngressService,
    private readonly messaging: MessagingService,
    private readonly providers: SmsProviderRegistry,
  ) {}

  @Post("sms/:phoneNumberId")
  @HttpCode(200)
  async inbound(
    @Param("phoneNumberId") phoneNumberId: string,
    @Headers("x-twilio-signature") signature: string | undefined,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const params = parseCarrierForm(carrierRawBody(request));
    if (!params) return this.reject(reply);
    const authenticated = await this.authenticate(reply, phoneNumberId, `/carrier/twilio/sms/${phoneNumberId}`, "inbound", signature, params);
    if (!authenticated) return;
    try {
      const texts = await this.providers.get("twilio").parseInboundWebhook({
        canonicalUrl: authenticated.canonicalUrl, headers: { "x-twilio-signature": signature }, params,
      });
      // A text to a number whose SMS is off, or that the adapter cannot attribute, is
      // acknowledged and not recorded.
      if (authenticated.endpoint) {
        for (const text of texts) await this.messaging.receiveInbound(authenticated.endpoint, text);
      }
    } catch {
      // Unrecorded: answer 503 so Twilio retries rather than losing a STOP.
      return void reply.status(503).header("cache-control", "no-store").send();
    }
    return this.twiml(reply);
  }

  @Post("sms-status/:phoneNumberId/:messageId")
  @HttpCode(204)
  async status(
    @Param("phoneNumberId") phoneNumberId: string,
    @Param("messageId") messageId: string,
    @Headers("x-twilio-signature") signature: string | undefined,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const params = parseCarrierForm(carrierRawBody(request));
    if (!params || !MESSAGE_ID.test(messageId)) return this.reject(reply);
    const authenticated = await this.authenticate(
      reply, phoneNumberId, `/carrier/twilio/sms-status/${phoneNumberId}/${messageId}`, "delivery", signature, params,
    );
    if (!authenticated) return;
    try {
      const events = await this.providers.get("twilio").parseDeliveryWebhook({
        canonicalUrl: authenticated.canonicalUrl, headers: { "x-twilio-signature": signature }, params,
      });
      if (authenticated.endpoint) {
        for (const event of events) {
          await this.messaging.applyDeliveryEvent({
            orgId: authenticated.orgId, endpointId: authenticated.endpoint.id, messageId, event,
          });
        }
      }
    } catch {
      return void reply.status(503).header("cache-control", "no-store").send();
    }
    return void reply.status(204).send();
  }

  private async authenticate(
    reply: FastifyReply,
    phoneNumberId: string,
    routePath: string,
    purpose: "inbound" | "delivery",
    signature: string | undefined,
    params: Readonly<Record<string, string>>,
  ) {
    try {
      const authenticated = await this.ingress.authenticate({
        provider: "twilio", phoneNumberId, routePath, purpose,
        request: { headers: { "x-twilio-signature": signature ?? "" }, params },
      });
      if (!authenticated) this.reject(reply);
      return authenticated;
    } catch {
      // No public base URL (MessagingIngressNotConfiguredError) or the database is unreachable:
      // Acalys cannot decide, which is ours to fix and not the sender's fault, so Twilio retries.
      void reply.status(503).header("cache-control", "no-store").send();
      return null;
    }
  }

  private reject(reply: FastifyReply): void {
    void reply.status(403).header("cache-control", "no-store").send();
  }

  private twiml(reply: FastifyReply): void {
    void reply.status(200).header("content-type", "text/xml; charset=utf-8").header("cache-control", "no-store").send(NO_REPLY);
  }
}
