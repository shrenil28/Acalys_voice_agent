import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { TelephonyModule } from "../telephony/telephony.module.js";
import { MessagingComplianceController } from "./compliance/messaging-compliance.controller.js";
import { IndiaMessagingController } from "./compliance/india/india-messaging.controller.js";
import { IndiaMessagingModule } from "./compliance/india/india-messaging.module.js";
import { MessagingComplianceModule } from "./compliance/messaging-compliance.module.js";
import { UsMessagingController } from "./compliance/us/us-messaging.controller.js";
import { UsMessagingModule } from "./compliance/us/us-messaging.module.js";
import { ComplianceProvidersModule } from "./compliance-providers.module.js";
import { MessagingIngressService } from "./messaging-ingress.service.js";
import { MessagingRoutingController } from "./messaging-routing.controller.js";
import { MessagingRoutingModule } from "./messaging-routing.module.js";
import { MessagingController } from "./messaging.controller.js";
import { MessagingService } from "./messaging.service.js";
import { MessagingTransportController } from "./messaging-transport.controller.js";
import { MessagingTransportService } from "./messaging-transport.service.js";
import { ExotelMessagingWebhookController } from "./providers/exotel/exotel-messaging-webhook.controller.js";
import { TelnyxMessagingWebhookController } from "./providers/telnyx/telnyx-messaging-webhook.controller.js";
import { TwilioMessagingWebhookController } from "./providers/twilio/twilio-messaging-webhook.controller.js";
import { SmsDeliveryModule } from "./sms-delivery.module.js";
import { SmsProvidersModule } from "./sms-providers.module.js";

/**
 * SMS on organization endpoints (T7 4a, phase 1): the provider-neutral core, its dashboard API,
 * and each provider's webhook routes. Providers themselves live in `SmsProvidersModule`.
 */
@Module({
  imports: [
    AuthModule, TelephonyModule, SmsProvidersModule, MessagingComplianceModule, ComplianceProvidersModule, UsMessagingModule,
    IndiaMessagingModule, MessagingRoutingModule, SmsDeliveryModule,
  ],
  controllers: [
    MessagingController, MessagingComplianceController, UsMessagingController, IndiaMessagingController, TwilioMessagingWebhookController,
    TelnyxMessagingWebhookController, ExotelMessagingWebhookController, MessagingRoutingController,
    MessagingTransportController,
  ],
  providers: [MessagingService, MessagingIngressService, MessagingTransportService],
  exports: [MessagingService],
})
export class MessagingModule {}
