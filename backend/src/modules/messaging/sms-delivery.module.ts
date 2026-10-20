import { Module } from "@nestjs/common";
import { MessagingComplianceModule } from "./compliance/messaging-compliance.module.js";
import { SmsDeliveryService } from "./sms-delivery.service.js";

/**
 * Applying providers' delivery reports (SMS phase 4B): a module of its own so the API (webhook
 * routes), the runtime worker (the SMS Tool's sends) and the telephony worker (the status sweep)
 * all apply them through the one service, without importing each other.
 */
@Module({
  imports: [MessagingComplianceModule],
  providers: [SmsDeliveryService],
  exports: [SmsDeliveryService],
})
export class SmsDeliveryModule {}
