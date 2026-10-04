import { Module } from "@nestjs/common";
import { env } from "../../../config/env.js";
import { MESSAGE_TEMPLATE_RENDERERS, MessageTemplateRegistry } from "../message-templates.js";
import { SmsProvidersModule } from "../sms-providers.module.js";
import { IndiaFactsGatherer } from "./india/india-facts.gatherer.js";
import { IndiaTemplateRenderer } from "./india/india-template-renderer.js";
import { JURISDICTION_FACTS_GATHERERS } from "./jurisdiction-facts.js";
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
    // Each jurisdiction with records of its own adds its gatherer and renderer here, nowhere else.
    IndiaFactsGatherer,
    IndiaTemplateRenderer,
    { provide: JURISDICTION_FACTS_GATHERERS, useFactory: (india: IndiaFactsGatherer) => [india], inject: [IndiaFactsGatherer] },
    { provide: MESSAGE_TEMPLATE_RENDERERS, useFactory: (india: IndiaTemplateRenderer) => [india], inject: [IndiaTemplateRenderer] },
    MessageTemplateRegistry,
    MessagingComplianceEngine,
    MessagingConsentService,
    MessagingRegistrationService,
    MessagingComplianceService,
  ],
  exports: [
    MessagingComplianceEngine, MessagingConsentService, MessagingRegistrationService, MessagingComplianceService, MESSAGING_POLICY_REGISTRY,
    MessageTemplateRegistry, JURISDICTION_FACTS_GATHERERS,
  ],
})
export class MessagingComplianceModule {}
