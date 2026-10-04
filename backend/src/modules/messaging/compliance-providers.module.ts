import { Module } from "@nestjs/common";
import { MessagingComplianceProviderRegistry } from "./compliance/compliance-provider-registry.js";
import { MESSAGING_COMPLIANCE_PROVIDERS } from "./compliance/compliance-provider.js";
import { TwilioMessagingComplianceProvider } from "./providers/twilio/twilio-compliance.provider.js";

/**
 * Every production compliance provider (SMS phase 3A), and the registry that selects among them.
 * Like `SmsProvidersModule` for transport, the only place a provider's compliance integration is
 * named; the compliance domain reaches it only through the registry.
 */
@Module({
  providers: [
    TwilioMessagingComplianceProvider,
    {
      provide: MESSAGING_COMPLIANCE_PROVIDERS,
      inject: [TwilioMessagingComplianceProvider],
      useFactory: (twilio: TwilioMessagingComplianceProvider) => [twilio],
    },
    MessagingComplianceProviderRegistry,
  ],
  exports: [MessagingComplianceProviderRegistry, TwilioMessagingComplianceProvider],
})
export class ComplianceProvidersModule {}
