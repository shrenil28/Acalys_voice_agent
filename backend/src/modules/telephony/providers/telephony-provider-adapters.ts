import type { CarrierNumberAdminPort } from "../carrier-number-admin.port.js";
import { TwilioNumberAdminAdapter } from "../twilio-number-admin.adapter.js";
import { PlivoCredentialValidationAdapter } from "./plivo/plivo-credential-validation.adapter.js";
import { PlivoWebhookAdapter } from "./plivo/plivo-webhook.adapter.js";
import {
  plivoCredentials,
  telnyxCredentials,
  twilioCredentials,
  type TelephonyProviderCredentials,
} from "./telephony-provider-specs.js";
import { TelnyxCredentialValidationAdapter } from "./telnyx/telnyx-credential-validation.adapter.js";
import { TelnyxWebhookAdapter } from "./telnyx/telnyx-webhook.adapter.js";
import type { CarrierApplicationPort } from "../carrier-application/carrier-application.port.js";
import {
  TelnyxNumberAdminAdapter,
  type TelnyxNumberDesired,
  type TelnyxNumberRecord,
} from "./telnyx/telnyx-number-admin.adapter.js";
import {
  TELNYX_APPLICATION_SETTINGS_VERSION,
  TelnyxCallControlApplicationAdapter,
} from "./telnyx/telnyx-call-control-application.adapter.js";
import type { CarrierCredentialValidationPort } from "./twilio/twilio-credential-validation.adapter.js";
import { TwilioCredentialValidationAdapter } from "./twilio/twilio-credential-validation.adapter.js";
import type { CarrierWebhookAdapter } from "./carrier-webhook-adapter.js";
import type { CarrierCallFactsPort } from "./carrier-call-facts.port.js";
import { TwilioCallFactsAdapter } from "./twilio/twilio-call-facts.adapter.js";
import type { CarrierUsagePort } from "./carrier-usage.port.js";
import { TWILIO_VOICE_USAGE_CATEGORIES, TwilioUsageAdapter } from "./twilio/twilio-usage.adapter.js";
import { TwilioWebhookAdapter } from "./twilio/twilio-webhook.adapter.js";
import type { CarrierSipTerminationPort, TelnyxTerminationPort } from "../outbound/outbound-trunk.port.js";
import { TelnyxSipTerminationAdapter } from "./telnyx/telnyx-sip-termination.adapter.js";
import {
  TwilioSipTerminationAdapter,
  twilioTerminationClient,
} from "./twilio/twilio-sip-termination.adapter.js";

/**
 * SDK-backed adapters, bound per provider.
 *
 * Kept apart from the specs so the catalogue can read capabilities without loading carrier
 * clients. A unit test requires an adapter here for every provider whose `numberProvisioning`
 * is available, and nothing here for any provider whose is not.
 */

export type CarrierNumberAdminFactory = (credentials: TelephonyProviderCredentials) => CarrierNumberAdminPort;
export type CarrierCredentialValidationFactory = (
  credentials: TelephonyProviderCredentials,
) => CarrierCredentialValidationPort;
export type CarrierWebhookAdapterFactory = (
  credentials: TelephonyProviderCredentials,
) => CarrierWebhookAdapter;

const NUMBER_ADMIN_ADAPTERS: Readonly<Record<string, CarrierNumberAdminFactory>> = {
  twilio: (credentials) => {
    const twilio = twilioCredentials(credentials);
    return new TwilioNumberAdminAdapter(twilio.accountSid, twilio.authToken);
  },
};

const CREDENTIAL_VALIDATION_ADAPTERS: Readonly<Record<string, CarrierCredentialValidationFactory>> = {
  twilio: (credentials) => new TwilioCredentialValidationAdapter(twilioCredentials(credentials)),
  telnyx: (credentials) => new TelnyxCredentialValidationAdapter(telnyxCredentials(credentials)),
  plivo: (credentials) => new PlivoCredentialValidationAdapter(plivoCredentials(credentials)),
};

export type CarrierSipTerminationFactory = (credentials: TelephonyProviderCredentials) => CarrierSipTerminationPort;

const SIP_TERMINATION_ADAPTERS: Readonly<Record<string, CarrierSipTerminationFactory>> = {
  twilio: (credentials) => new TwilioSipTerminationAdapter(twilioTerminationClient(twilioCredentials(credentials))),
};

export function carrierSipTerminationFactory(providerKey: string): CarrierSipTerminationFactory | undefined {
  return Object.hasOwn(SIP_TERMINATION_ADAPTERS, providerKey) ? SIP_TERMINATION_ADAPTERS[providerKey] : undefined;
}

/**
 * Telnyx termination is a profile plus per-generation credential connections, not a Twilio
 * trunk, so it has its own port; the binding service dispatches on the provider.
 */
export function telnyxTerminationFactory(): (credentials: TelephonyProviderCredentials) => TelnyxTerminationPort {
  return (credentials) => new TelnyxSipTerminationAdapter(telnyxCredentials(credentials).apiKey);
}

export function providersWithSipTerminationAdapter(): string[] {
  return [...Object.keys(SIP_TERMINATION_ADAPTERS), "telnyx"];
}

export type CarrierCallFactsFactory = (credentials: TelephonyProviderCredentials) => CarrierCallFactsPort;

const CALL_FACTS_ADAPTERS: Readonly<Record<string, CarrierCallFactsFactory>> = {
  twilio: (credentials) => TwilioCallFactsAdapter.forCredentials(twilioCredentials(credentials)),
};

export function carrierCallFactsFactory(providerKey: string): CarrierCallFactsFactory | undefined {
  return Object.hasOwn(CALL_FACTS_ADAPTERS, providerKey) ? CALL_FACTS_ADAPTERS[providerKey] : undefined;
}

export type CarrierUsageBinding = {
  readonly adapter: (credentials: TelephonyProviderCredentials) => CarrierUsagePort;
  /** The carrier's voice usage categories, compared side by side with Acalys' own facts. */
  readonly voiceCategories: readonly string[];
};

const USAGE_ADAPTERS: Readonly<Record<string, CarrierUsageBinding>> = {
  twilio: {
    adapter: (credentials) => TwilioUsageAdapter.forCredentials(twilioCredentials(credentials)),
    voiceCategories: TWILIO_VOICE_USAGE_CATEGORIES,
  },
};

export function carrierUsageBinding(providerKey: string): CarrierUsageBinding | undefined {
  return Object.hasOwn(USAGE_ADAPTERS, providerKey) ? USAGE_ADAPTERS[providerKey] : undefined;
}

export type CarrierApplicationBinding = {
  readonly adapter: (credentials: TelephonyProviderCredentials) => CarrierApplicationPort;
  /** Versions the adapter's constant settings, so changing them re-applies every application. */
  readonly settingsVersion: string;
};

/** Carriers that deliver a number's calls through an application Acalys owns. */
const APPLICATION_ADAPTERS: Readonly<Record<string, CarrierApplicationBinding>> = {
  telnyx: {
    adapter: (credentials) => new TelnyxCallControlApplicationAdapter(telnyxCredentials(credentials).apiKey),
    settingsVersion: TELNYX_APPLICATION_SETTINGS_VERSION,
  },
};

export function carrierApplicationBinding(providerKey: string): CarrierApplicationBinding | undefined {
  return Object.hasOwn(APPLICATION_ADAPTERS, providerKey) ? APPLICATION_ADAPTERS[providerKey] : undefined;
}

/** A number routed by naming the owned application (Telnyx `connection_id`), not by URLs. */
export interface ApplicationRoutedNumberAdmin {
  observe(number: string): Promise<TelnyxNumberRecord | null>;
  apply(record: TelnyxNumberRecord, desired: TelnyxNumberDesired): Promise<void>;
}

export type ApplicationRoutedNumberAdminFactory = (credentials: TelephonyProviderCredentials) => ApplicationRoutedNumberAdmin;

const APPLICATION_NUMBER_ADAPTERS: Readonly<Record<string, ApplicationRoutedNumberAdminFactory>> = {
  telnyx: (credentials) => new TelnyxNumberAdminAdapter(telnyxCredentials(credentials).apiKey),
};

export function applicationRoutedNumberAdminFactory(providerKey: string): ApplicationRoutedNumberAdminFactory | undefined {
  return Object.hasOwn(APPLICATION_NUMBER_ADAPTERS, providerKey) ? APPLICATION_NUMBER_ADAPTERS[providerKey] : undefined;
}

/** Every provider whose numbers Acalys can route, by either mechanism. */
export function providersWithNumberRoutingAdapter(): string[] {
  return [...Object.keys(NUMBER_ADMIN_ADAPTERS), ...Object.keys(APPLICATION_NUMBER_ADAPTERS)];
}

const WEBHOOK_ADAPTERS: Readonly<Record<string, CarrierWebhookAdapterFactory>> = {
  twilio: (credentials) => new TwilioWebhookAdapter(twilioCredentials(credentials)),
  telnyx: (credentials) => new TelnyxWebhookAdapter(telnyxCredentials(credentials)),
  plivo: (credentials) => new PlivoWebhookAdapter(plivoCredentials(credentials)),
};

export function carrierNumberAdminFactory(providerKey: string): CarrierNumberAdminFactory | undefined {
  return Object.hasOwn(NUMBER_ADMIN_ADAPTERS, providerKey) ? NUMBER_ADMIN_ADAPTERS[providerKey] : undefined;
}

export function providersWithNumberAdminAdapter(): string[] {
  return Object.keys(NUMBER_ADMIN_ADAPTERS);
}

export function carrierCredentialValidationFactory(
  providerKey: string,
): CarrierCredentialValidationFactory | undefined {
  return Object.hasOwn(CREDENTIAL_VALIDATION_ADAPTERS, providerKey)
    ? CREDENTIAL_VALIDATION_ADAPTERS[providerKey]
    : undefined;
}

export function providersWithCredentialValidationAdapter(): string[] {
  return Object.keys(CREDENTIAL_VALIDATION_ADAPTERS);
}

export function carrierWebhookAdapterFactory(providerKey: string): CarrierWebhookAdapterFactory | undefined {
  return Object.hasOwn(WEBHOOK_ADAPTERS, providerKey) ? WEBHOOK_ADAPTERS[providerKey] : undefined;
}

export function providersWithWebhookAdapter(): string[] {
  return Object.keys(WEBHOOK_ADAPTERS);
}
