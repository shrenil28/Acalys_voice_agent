import { Module } from "@nestjs/common";
import { TelnyxSmsProviderAdapter } from "./providers/telnyx/telnyx-sms-provider.adapter.js";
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
    TelnyxSmsProviderAdapter,
    {
      provide: SMS_PROVIDER_ADAPTERS,
      inject: [TwilioSmsProviderAdapter, TelnyxSmsProviderAdapter],
      useFactory: (twilio: TwilioSmsProviderAdapter, telnyx: TelnyxSmsProviderAdapter) => [twilio, telnyx],
    },
    SmsProviderRegistry,
  ],
  exports: [SmsProviderRegistry, TwilioSmsProviderAdapter, TelnyxSmsProviderAdapter],
})
export class SmsProvidersModule {}
