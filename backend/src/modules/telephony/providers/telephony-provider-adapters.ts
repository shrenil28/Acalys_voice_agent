import type { CarrierNumberAdminPort } from "../carrier-number-admin.port.js";
import { TwilioNumberAdminAdapter } from "../twilio-number-admin.adapter.js";
import { PlivoCredentialValidationAdapter } from "./plivo/plivo-credential-validation.adapter.js";
import { VobizCredentialValidationAdapter } from "./vobiz/vobiz-credential-validation.adapter.js";
import { ExotelCredentialValidationAdapter } from "./exotel/exotel-credential-validation.adapter.js";
import { CloudonixCredentialValidationAdapter } from "./cloudonix/cloudonix-credential-validation.adapter.js";
import { VonageCredentialValidationAdapter } from "./vonage/vonage-credential-validation.adapter.js";
import { VONAGE_APPLICATION_SETTINGS_VERSION, VonageApplicationAdapter } from "./vonage/vonage-application.adapter.js";
import { VonageNumberAdminAdapter } from "./vonage/vonage-number-admin.adapter.js";
import { VonageWebhookAdapter } from "./vonage/vonage-webhook.adapter.js";
import { AsteriskCredentialValidationAdapter } from "./asterisk/asterisk-credential-validation.adapter.js";
import { CLOUDONIX_APPLICATION_SETTINGS_VERSION, CloudonixApplicationAdapter } from "./cloudonix/cloudonix-application.adapter.js";
import { CloudonixNumberAdminAdapter } from "./cloudonix/cloudonix-number-admin.adapter.js";
import { CloudonixWebhookAdapter } from "./cloudonix/cloudonix-webhook.adapter.js";
import { CloudonixSessionsApi } from "./cloudonix/cloudonix-sessions.js";
import { CloudonixSipTerminationAdapter } from "./cloudonix/cloudonix-sip-termination.adapter.js";
import { EXOTEL_TRUNK_SETTINGS_VERSION, ExotelApplicationAdapter } from "./exotel/exotel-application.adapter.js";
import { ExotelNumberAdminAdapter } from "./exotel/exotel-number-admin.adapter.js";
import { ExotelSipTerminationAdapter } from "./exotel/exotel-sip-termination.adapter.js";
import { VOBIZ_APPLICATION_SETTINGS_VERSION, VobizApplicationAdapter } from "./vobiz/vobiz-application.adapter.js";
import { VobizNumberAdminAdapter } from "./vobiz/vobiz-number-admin.adapter.js";
import { VobizWebhookAdapter } from "./vobiz/vobiz-webhook.adapter.js";
import { VobizCallFactsAdapter } from "./vobiz/vobiz-calls.js";
import { VobizSipTerminationAdapter } from "./vobiz/vobiz-sip-termination.adapter.js";
import { PlivoWebhookAdapter } from "./plivo/plivo-webhook.adapter.js";
import { PLIVO_APPLICATION_SETTINGS_VERSION, PlivoApplicationAdapter } from "./plivo/plivo-application.adapter.js";
import { PlivoNumberAdminAdapter } from "./plivo/plivo-number-admin.adapter.js";
import { PlivoCallFactsAdapter } from "./plivo/plivo-call-facts.adapter.js";
import {
  plivoCredentials,
  vobizCredentials,
  exotelCredentials,
  cloudonixCredentials,
  vonageCredentials,
  asteriskCredentials,
  telnyxCredentials,
  twilioCredentials,
  type TelephonyProviderCredentials,
  TELEPHONY_PROVIDERS,
} from "./telephony-provider-specs.js";
import { TelnyxCredentialValidationAdapter } from "./telnyx/telnyx-credential-validation.adapter.js";
import { TelnyxWebhookAdapter } from "./telnyx/telnyx-webhook.adapter.js";
import type { CarrierApplicationPort } from "../carrier-application/carrier-application.port.js";
import { TelnyxNumberAdminAdapter } from "./telnyx/telnyx-number-admin.adapter.js";
import type { ApplicationRoutedNumberAdmin } from "../carrier-application/application-number.js";

export type { ApplicationRoutedNumberAdmin };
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
import type {
  CarrierSipTerminationPort, CloudonixTerminationPort, ExotelTerminationPort, PlivoTerminationPort, TelnyxTerminationPort, VobizTerminationPort,
} from "../outbound/outbound-trunk.port.js";
import { PlivoSipTerminationAdapter } from "./plivo/plivo-sip-termination.adapter.js";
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
  vobiz: (credentials) => new VobizCredentialValidationAdapter(vobizCredentials(credentials)),
  exotel: (credentials) => new ExotelCredentialValidationAdapter(exotelCredentials(credentials)),
  cloudonix: (credentials) => new CloudonixCredentialValidationAdapter(cloudonixCredentials(credentials)),
  vonage: (credentials) => new VonageCredentialValidationAdapter(vonageCredentials(credentials)),
  asterisk: (credentials) => new AsteriskCredentialValidationAdapter(asteriskCredentials(credentials)),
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

/** Plivo termination is a Zentrunk trunk-and-credential pair per generation; its own port too. */
export function plivoTerminationFactory(): (credentials: TelephonyProviderCredentials) => PlivoTerminationPort {
  return (credentials) => new PlivoSipTerminationAdapter(plivoCredentials(credentials));
}

/** Vobiz termination is one trunk per binding and account-scoped credentials; its own port too. */
export function vobizTerminationFactory(): (credentials: TelephonyProviderCredentials) => VobizTerminationPort {
  return (credentials) => new VobizSipTerminationAdapter(vobizCredentials(credentials));
}

/** Exotel termination is credentials on the account's owned trunk (its carrier application). */
export function exotelTerminationFactory(): (credentials: TelephonyProviderCredentials) => ExotelTerminationPort {
  return (credentials) => new ExotelSipTerminationAdapter(exotelCredentials(credentials));
}

/** Cloudonix termination is only the domain's auto alias, read on every pass. */
export function cloudonixTerminationFactory(): (credentials: TelephonyProviderCredentials) => CloudonixTerminationPort {
  return (credentials) => new CloudonixSipTerminationAdapter(cloudonixCredentials(credentials));
}

export function providersWithSipTerminationAdapter(): string[] {
  // A customer's PBX (`asterisk`) or Vonage SIP trunk needs no carrier client: its termination is
  // the host and digest the account declares, applied to LiveKit by the binding service.
  return [...Object.keys(SIP_TERMINATION_ADAPTERS), "telnyx", "plivo", "vobiz", "exotel", "cloudonix", "asterisk", "vonage"];
}

export type CarrierCallFactsFactory = (credentials: TelephonyProviderCredentials) => CarrierCallFactsPort;

const CALL_FACTS_ADAPTERS: Readonly<Record<string, CarrierCallFactsFactory>> = {
  twilio: (credentials) => TwilioCallFactsAdapter.forCredentials(twilioCredentials(credentials)),
  plivo: (credentials) => new PlivoCallFactsAdapter(plivoCredentials(credentials)),
  vobiz: (credentials) => new VobizCallFactsAdapter(vobizCredentials(credentials)),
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
  /**
   * Whether the carrier's events name the application they came through (Telnyx does). Where
   * they do, an event naming another application is refused even with a valid signature.
   */
  readonly eventsNameApplication: boolean;
  /**
   * Whether the application is a SIP destination rather than a webhook (Exotel's trunk): its
   * desired state then includes the organization's LiveKit SIP host.
   */
  readonly sipRouted?: boolean;
};

/** Carriers that deliver a number's calls through an application Acalys owns. */
const APPLICATION_ADAPTERS: Readonly<Record<string, CarrierApplicationBinding>> = {
  telnyx: {
    adapter: (credentials) => new TelnyxCallControlApplicationAdapter(telnyxCredentials(credentials).apiKey),
    settingsVersion: TELNYX_APPLICATION_SETTINGS_VERSION,
    eventsNameApplication: true,
  },
  plivo: {
    adapter: (credentials) => new PlivoApplicationAdapter(plivoCredentials(credentials)),
    settingsVersion: PLIVO_APPLICATION_SETTINGS_VERSION,
    eventsNameApplication: false,
  },
  vobiz: {
    adapter: (credentials) => new VobizApplicationAdapter(vobizCredentials(credentials)),
    settingsVersion: VOBIZ_APPLICATION_SETTINGS_VERSION,
    eventsNameApplication: false,
  },
  // Exotel's "application" is the SIP trunk Acalys owns; calls reach LiveKit trunk-first.
  exotel: {
    adapter: (credentials) => new ExotelApplicationAdapter(exotelCredentials(credentials)),
    settingsVersion: EXOTEL_TRUNK_SETTINGS_VERSION,
    eventsNameApplication: false,
    sipRouted: true,
  },
  // A CXML voice application; its requests are confirmed through Cloudonix's session API.
  cloudonix: {
    adapter: (credentials) => new CloudonixApplicationAdapter(cloudonixCredentials(credentials)),
    settingsVersion: CLOUDONIX_APPLICATION_SETTINGS_VERSION,
    eventsNameApplication: false,
  },
  // A Voice application answered by NCCO; its requests are signed JWTs bound to their bodies. The
  // JWT's `application_id` claim is not relied on until certification shows Vonage always sends it.
  vonage: {
    adapter: (credentials) => new VonageApplicationAdapter(vonageCredentials(credentials)),
    settingsVersion: VONAGE_APPLICATION_SETTINGS_VERSION,
    eventsNameApplication: false,
  },
};

export function carrierApplicationBinding(providerKey: string): CarrierApplicationBinding | undefined {
  return Object.hasOwn(APPLICATION_ADAPTERS, providerKey) ? APPLICATION_ADAPTERS[providerKey] : undefined;
}

export type ApplicationRoutedNumberAdminFactory = (credentials: TelephonyProviderCredentials) => ApplicationRoutedNumberAdmin;

const APPLICATION_NUMBER_ADAPTERS: Readonly<Record<string, ApplicationRoutedNumberAdminFactory>> = {
  telnyx: (credentials) => new TelnyxNumberAdminAdapter(telnyxCredentials(credentials).apiKey),
  plivo: (credentials) => new PlivoNumberAdminAdapter(plivoCredentials(credentials)),
  vobiz: (credentials) => new VobizNumberAdminAdapter(vobizCredentials(credentials)),
  exotel: (credentials) => new ExotelNumberAdminAdapter(exotelCredentials(credentials)),
  cloudonix: (credentials) => new CloudonixNumberAdminAdapter(cloudonixCredentials(credentials)),
  vonage: (credentials) => new VonageNumberAdminAdapter(vonageCredentials(credentials)),
};

export function applicationRoutedNumberAdminFactory(providerKey: string): ApplicationRoutedNumberAdminFactory | undefined {
  return Object.hasOwn(APPLICATION_NUMBER_ADAPTERS, providerKey) ? APPLICATION_NUMBER_ADAPTERS[providerKey] : undefined;
}

/** Every provider whose numbers Acalys can route, by either mechanism. */
/**
 * Providers with a way to route a number: a number adapter, an application-routed one, or --
 * for a customer's own PBX -- the customer's dialplan (`routedByCustomer`), which needs none.
 */
export function providersWithNumberRoutingAdapter(): string[] {
  return [
    ...Object.keys(NUMBER_ADMIN_ADAPTERS),
    ...Object.keys(APPLICATION_NUMBER_ADAPTERS),
    ...TELEPHONY_PROVIDERS.filter((provider) => provider.routedByCustomer).map((provider) => provider.key),
  ];
}

const WEBHOOK_ADAPTERS: Readonly<Record<string, CarrierWebhookAdapterFactory>> = {
  twilio: (credentials) => new TwilioWebhookAdapter(twilioCredentials(credentials)),
  telnyx: (credentials) => new TelnyxWebhookAdapter(telnyxCredentials(credentials)),
  plivo: (credentials) => new PlivoWebhookAdapter(plivoCredentials(credentials)),
  vobiz: (credentials) => new VobizWebhookAdapter(vobizCredentials(credentials)),
  cloudonix: (credentials) => new CloudonixWebhookAdapter(
    cloudonixCredentials(credentials),
    new CloudonixSessionsApi(cloudonixCredentials(credentials)),
  ),
  vonage: (credentials) => new VonageWebhookAdapter(vonageCredentials(credentials)),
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
