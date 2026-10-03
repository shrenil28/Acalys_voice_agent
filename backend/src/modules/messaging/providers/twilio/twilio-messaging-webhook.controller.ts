import { Controller, Headers, HttpCode, Param, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { carrierRawBody, parseCarrierForm } from "../calls/inbound/carrier-webhook-body.js";
import { MessagingService } from "./messaging.service.js";
import { TwilioMessagingAuthService } from "./twilio-messaging-auth.service.js";

const SID = /^(SM|MM)[0-9a-f]{32}$/;
const E164 = /^\+[1-9][0-9]{6,14}$/;
const MESSAGE_ID = /^smsm_[0-9a-z]{26}$/;
/** An empty TwiML answer: Acalys records, it does not reply. Twilio's own STOP/HELP replies stand. */
const NO_REPLY = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

/**
 * Twilio's messaging callbacks for numbers with SMS turned on (T7 slice 4a): inbound texts, and
 * delivery reports for texts Acalys sent. Authenticated exactly as the voice routes are; one
 * answer for every failure, so neither route reveals which numbers or messages exist.
 */
@Controller("carrier/twilio")
export class TwilioMessagingWebhookController {
  constructor(
    private readonly auth: TwilioMessagingAuthService,
    private readonly messaging: MessagingService,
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
    const registration = await this.authenticate(reply, phoneNumberId, `/carrier/twilio/sms/${phoneNumberId}`, signature, params);
    if (!registration) return;
    const sid = params.MessageSid ?? "";
    const from = params.From ?? "";
    // A text to a number whose SMS was turned off, or from a sender Acalys cannot attribute (a
    // short code, an alphanumeric id), is acknowledged and not recorded.
    if (!SID.test(sid) || !E164.test(from) || params.To !== registration.number || !registration.smsEnabled) {
      return this.twiml(reply);
    }
    try {
      await this.messaging.receive({
        orgId: registration.orgId,
        phoneNumberId: registration.phoneNumberId,
        acalysNumber: registration.number,
        sid,
        from,
        body: params.Body ?? "",
      });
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
    const registration = await this.authenticate(
      reply, phoneNumberId, `/carrier/twilio/sms-status/${phoneNumberId}/${messageId}`, signature, params,
    );
    if (!registration) return;
    const sid = params.MessageSid ?? "";
    const errorCode = /^[1-9][0-9]{0,5}$/.test(params.ErrorCode ?? "") ? Number(params.ErrorCode) : null;
    if (SID.test(sid)) {
      try {
        await this.messaging.applyStatus({
          orgId: registration.orgId,
          phoneNumberId: registration.phoneNumberId,
          messageId,
          sid,
          status: params.MessageStatus ?? params.SmsStatus ?? "",
          errorCode,
        });
      } catch {
        return void reply.status(503).header("cache-control", "no-store").send();
      }
    }
    return void reply.status(204).send();
  }

  private async authenticate(
    reply: FastifyReply,
    phoneNumberId: string,
    routePath: string,
    signature: string | undefined,
    params: Readonly<Record<string, string>>,
  ) {
    try {
      const registration = await this.auth.authenticate({ phoneNumberId, routePath, signature: signature ?? "", params });
      if (!registration) this.reject(reply);
      return registration;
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
