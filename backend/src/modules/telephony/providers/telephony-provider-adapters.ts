import type { CarrierNumberAdminPort } from "../carrier-number-admin.port.js";
import { TwilioNumberAdminAdapter } from "../twilio-number-admin.adapter.js";
import type { TelephonyProviderCredentials } from "./telephony-provider-specs.js";
import type { CarrierCredentialValidationPort } from "./twilio/twilio-credential-validation.adapter.js";
import { TwilioCredentialValidationAdapter } from "./twilio/twilio-credential-validation.adapter.js";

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

const NUMBER_ADMIN_ADAPTERS: Readonly<Record<string, CarrierNumberAdminFactory>> = {
  twilio: (credentials) => new TwilioNumberAdminAdapter(credentials.accountSid, credentials.authToken),
};

const CREDENTIAL_VALIDATION_ADAPTERS: Readonly<Record<string, CarrierCredentialValidationFactory>> = {
  twilio: (credentials) => new TwilioCredentialValidationAdapter(credentials),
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
