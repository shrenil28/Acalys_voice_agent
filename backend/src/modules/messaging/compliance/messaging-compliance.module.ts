import { Module } from "@nestjs/common";
import { env } from "../../../config/env.js";
import { SmsProvidersModule } from "../sms-providers.module.js";
import { MessagingComplianceEngine, MESSAGING_POLICY_REGISTRY, defaultPolicyRegistry } from "./messaging-compliance.engine.js";
import { MessagingComplianceService } from "./messaging-compliance.service.js";
import { MessagingConsentService } from "./messaging-consent.service.js";
import { MessagingRegistrationService } from "./messaging-registration.service.js";

/**
 * The messaging compliance domain (SMS phase 2): the consent ledger, registrations, jurisdiction
 * policies and the engine that applies them. No HTTP and no provider: the API (MessagingModule)
 * and the runtime worker (the SMS Tool) both import it, so both send through the same gate.
 */
@Module({
  imports: [SmsProvidersModule],
  providers: [
    {
      provide: MESSAGING_POLICY_REGISTRY,
      useFactory: () => defaultPolicyRegistry({ grandfatheredUntil: env().SMS_US_REGISTRATION_GRACE_UNTIL }),
    },
    MessagingComplianceEngine,
    MessagingConsentService,
    MessagingRegistrationService,
    MessagingComplianceService,
  ],
  exports: [MessagingComplianceEngine, MessagingConsentService, MessagingRegistrationService, MessagingComplianceService, MESSAGING_POLICY_REGISTRY],
})
export class MessagingComplianceModule {}
