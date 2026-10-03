import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { TelephonyModule } from "../telephony/telephony.module.js";
import { MessagingIngressService } from "./messaging-ingress.service.js";
import { MessagingController } from "./messaging.controller.js";
import { MessagingService } from "./messaging.service.js";
import { TwilioMessagingWebhookController } from "./providers/twilio/twilio-messaging-webhook.controller.js";
import { SmsProvidersModule } from "./sms-providers.module.js";

/**
 * SMS on organization endpoints (T7 4a, phase 1): the provider-neutral core, its dashboard API,
 * and each provider's webhook routes. Providers themselves live in `SmsProvidersModule`.
 */
@Module({
  imports: [AuthModule, TelephonyModule, SmsProvidersModule],
  controllers: [MessagingController, TwilioMessagingWebhookController],
  providers: [MessagingService, MessagingIngressService],
  exports: [MessagingService],
})
export class MessagingModule {}
