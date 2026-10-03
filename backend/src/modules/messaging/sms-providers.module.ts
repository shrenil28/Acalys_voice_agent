import { Module } from "@nestjs/common";
import { TwilioSmsProviderAdapter } from "./providers/twilio/twilio-sms-provider.adapter.js";
import { SMS_PROVIDER_ADAPTERS, SmsProviderRegistry } from "./sms-provider-registry.js";

/**
 * Every production SMS provider adapter, and the registry that selects among them (phase 1).
 *
 * A module of its own, with no dependencies, so the API (MessagingModule, PhoneNumberModule), the
 * telephony worker (prices) and the runtime worker (the SMS Tool) can all import it without
 * importing each other. Adding a provider: provide its adapter here and add it to the array.
 */
@Module({
  providers: [
    TwilioSmsProviderAdapter,
    {
      provide: SMS_PROVIDER_ADAPTERS,
      inject: [TwilioSmsProviderAdapter],
      useFactory: (twilio: TwilioSmsProviderAdapter) => [twilio],
    },
    SmsProviderRegistry,
  ],
  exports: [SmsProviderRegistry, TwilioSmsProviderAdapter],
})
export class SmsProvidersModule {}
