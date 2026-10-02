import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { TelephonyModule } from "../telephony/telephony.module.js";
import { MessagingController } from "./messaging.controller.js";
import { MessagingService } from "./messaging.service.js";
import { TwilioMessagingAuthService } from "./twilio-messaging-auth.service.js";
import { TwilioMessagingWebhookController } from "./twilio-messaging-webhook.controller.js";

/** SMS on organization numbers (T7 slice 4a). */
@Module({
  imports: [AuthModule, TelephonyModule],
  controllers: [MessagingController, TwilioMessagingWebhookController],
  providers: [MessagingService, TwilioMessagingAuthService],
  exports: [MessagingService],
})
export class MessagingModule {}
