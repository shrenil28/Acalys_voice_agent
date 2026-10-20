import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { PROVIDER_REGISTRY, phoneNumberProviderCapabilities } from "../../src/modules/provider-catalog/provider-registry.js";
import {
  capabilityAvailable,
  TELEPHONY_CAPABILITIES,
  TELEPHONY_CAPABILITY_REQUIREMENTS,
} from "../../src/modules/telephony/providers/telephony-capabilities.js";
import {
  carrierNumberAdminFactory,
  carrierCredentialValidationFactory,
  carrierWebhookAdapterFactory,
  providersWithCredentialValidationAdapter,
  providersWithNumberAdminAdapter,
  providersWithWebhookAdapter,
  providersWithSipTerminationAdapter,
  carrierSipTerminationFactory,
  providersWithNumberRoutingAdapter,
  applicationRoutedNumberAdminFactory,
  carrierApplicationBinding,
} from "../../src/modules/telephony/providers/telephony-provider-adapters.js";
import {
  parseTelephonyCredentials,
  phoneNumberCapabilitiesFor,
  providersSupporting,
  renderTelephonyCapabilityMatrix,
  TELEPHONY_PROVIDERS,
  telephonyCapability,
  telephonyCredentialSpec,
  telephonySupports,
} from "../../src/modules/telephony/providers/telephony-provider-specs.js";
import {
  CreateTelephonyProviderAccountSchema,
  RotateTelephonyProviderAccountSchema,
} from "../../src/modules/telephony-provider-accounts/telephony-provider-account.schemas.js";
import { ImportPhoneNumberSchema, importInlineCredentials } from "../../src/modules/phone-numbers/phone-number.schemas.js";
import { TwilioLegacyEnvelopeSchema } from "../../src/modules/telephony/providers/twilio/twilio-credentials.js";

const credentials = { accountSid: `AC${"a".repeat(32)}`, authToken: "carrier-secret" };
const vonageAccount = { apiKey: "a1b2c3d4", apiSecret: "Xy9kLmN2pQ4rS6tU", signatureSecret: "sig-secret-0123456789abcdef" };

function discriminants(schema: { options: readonly { shape: { provider: { value: string } } }[] }): string[] {
  return schema.options.map((option) => option.shape.provider.value).sort();
}

describe("the typed telephony provider registry", () => {
  it("covers exactly the providers the catalogue lists as phone", () => {
    const phone = PROVIDER_REGISTRY
      .filter((entry) => entry.kinds.some(({ kind }) => kind === "phone"))
      .map((entry) => entry.providerKey)
      .sort();
    expect(TELEPHONY_PROVIDERS.map((spec) => spec.key).sort()).toEqual(phone);
    expect(new Set(TELEPHONY_PROVIDERS.map((spec) => spec.key)).size).toBe(TELEPHONY_PROVIDERS.length);
  });

  it("derives the public catalogue matrix instead of restating it", () => {
    for (const spec of TELEPHONY_PROVIDERS) {
      expect(phoneNumberProviderCapabilities(spec.key), spec.key).toEqual(phoneNumberCapabilitiesFor(spec.key));
    }
    expect(phoneNumberCapabilitiesFor("unknown-carrier")).toEqual({
      registration: { available: false, reasonCode: "provider_not_registered" },
      inboundVoice: false,
      outboundVoice: false,
      sms: false,
    });
    expect(telephonyCapability("unknown-carrier", "inboundVoice")).toEqual({
      status: "unavailable", reasonCode: "provider_not_registered",
    });
  });

  it("never advertises a capability without the capabilities it depends on", () => {
    for (const spec of TELEPHONY_PROVIDERS) {
      for (const capability of TELEPHONY_CAPABILITIES) {
        if (!capabilityAvailable(spec.capabilities[capability])) continue;
        const { allOf = [], anyOf = [] } = TELEPHONY_CAPABILITY_REQUIREMENTS[capability];
        for (const required of allOf) {
          expect(telephonySupports(spec.key, required), `${spec.key}.${capability} needs ${required}`).toBe(true);
        }
        if (anyOf.length > 0) {
          expect(anyOf.some((required) => telephonySupports(spec.key, required)), `${spec.key}.${capability}`).toBe(true);
        }
      }
    }
  });

  it("gives every unavailable capability a stable reason and every certification its evidence", () => {
    for (const spec of TELEPHONY_PROVIDERS) {
      for (const capability of TELEPHONY_CAPABILITIES) {
        const state = spec.capabilities[capability];
        if (state.status === "unavailable") expect(state.reasonCode, `${spec.key}.${capability}`).toMatch(/^[a-z_]+$/);
        if (state.status === "certified") expect(state.evidence.trim(), `${spec.key}.${capability}`).not.toBe("");
      }
    }
  });

  it("records no production certification until real-PSTN evidence exists", () => {
    // A tripwire, not a permanent rule: certifying a capability is a deliberate edit here too.
    const certified = TELEPHONY_PROVIDERS.flatMap((spec) => TELEPHONY_CAPABILITIES
      .filter((capability) => spec.capabilities[capability].status === "certified")
      .map((capability) => `${spec.key}.${capability}`));
    expect(certified).toEqual([]);
  });

  it("declares credentials for every account-capable provider and retains every historical reader", () => {
    for (const spec of TELEPHONY_PROVIDERS) {
      const holdsAccounts = telephonySupports(spec.key, "carrierAccount");
      if (holdsAccounts) expect(spec.credentials, spec.key).toBeDefined();
      if (!spec.credentials) continue;
      const versions = Object.keys(spec.credentials.versions).map(Number);
      expect(versions, spec.key).toContain(spec.credentials.currentVersion);
      expect(versions.every((version) => Number.isInteger(version) && version >= 1), spec.key).toBe(true);
    }
    expect(telephonyCredentialSpec("byo-sip")).toBeUndefined();
  });

  it("reads a stored document only with the reader for its own version", () => {
    expect(parseTelephonyCredentials("twilio", 1, credentials)).toEqual(credentials);
    expect(() => parseTelephonyCredentials("twilio", 2, credentials)).toThrow();
    expect(() => parseTelephonyCredentials("twilio", 1, { ...credentials, extra: "x" })).toThrow();
    expect(() => parseTelephonyCredentials("byo-sip", 1, { apiKey: "k" })).toThrow();
    // The legacy per-number reader is lenient, as the carrier paths always were, and typed.
    expect(TwilioLegacyEnvelopeSchema.parse({ accountSid: "legacy", authToken: "t", note: "x" }))
      .toEqual({ accountSid: "legacy", authToken: "t" });
  });

  it("binds an SDK adapter for exactly the providers that can provision numbers", () => {
    expect(providersWithNumberRoutingAdapter().sort()).toEqual(providersSupporting("numberProvisioning").sort());
    expect(providersWithNumberAdminAdapter()).toEqual(["twilio"]);
    expect(applicationRoutedNumberAdminFactory("telnyx")).toBeDefined();
    expect(applicationRoutedNumberAdminFactory("twilio")).toBeUndefined();
    // A carrier routing numbers through an application must also own one.
    expect(carrierApplicationBinding("telnyx")).toBeDefined();
    expect(carrierNumberAdminFactory("vonage")).toBeUndefined();
    expect(carrierNumberAdminFactory("toString")).toBeUndefined();
  });

  it("binds a validation adapter for exactly the providers that advertise credential validation", () => {
    expect(providersWithCredentialValidationAdapter().sort())
      .toEqual(providersSupporting("credentialValidation").sort());
    expect(carrierCredentialValidationFactory("byo-sip")).toBeUndefined();
    expect(carrierCredentialValidationFactory("constructor")).toBeUndefined();
  });

  it("binds an authenticator/normalizer for every provider advertising webhook authentication", () => {
    expect(providersWithWebhookAdapter().sort()).toEqual(providersSupporting("webhookAuthentication").sort());
    expect(providersWithSipTerminationAdapter().sort()).toEqual(providersSupporting("sipTermination").sort());
    expect(carrierSipTerminationFactory("vonage")).toBeUndefined();
    expect(carrierWebhookAdapterFactory("twilio")?.(credentials).eventKinds)
      .toEqual(["inbound_call", "voice_status", "call_refer"]);
    expect(carrierWebhookAdapterFactory("vonage")?.(vonageAccount).eventKinds).toEqual(["inbound_call", "voice_status"]);
    expect(carrierWebhookAdapterFactory("byo-sip")).toBeUndefined();
    expect(carrierWebhookAdapterFactory("__proto__")).toBeUndefined();
  });

  it("accepts account and inline-credential registration only for account-holding providers", () => {
    const carrierAccounts = providersSupporting("carrierAccount").sort();
    expect(discriminants(CreateTelephonyProviderAccountSchema as any)).toEqual(carrierAccounts);
    expect(discriminants(RotateTelephonyProviderAccountSchema as any)).toEqual(carrierAccounts);

    const inline = ImportPhoneNumberSchema.parse({ provider: "twilio", number: "+14155550123", ...credentials });
    expect(importInlineCredentials(inline)).toEqual(credentials);
    const referenced = ImportPhoneNumberSchema.parse({ provider: "twilio", number: "+14155550123", providerAccountId: "telacct_1" });
    expect(importInlineCredentials(referenced)).toBeNull();
    const telnyx = { apiKey: `KEY${"b".repeat(40)}`, publicKey: Buffer.alloc(32, 9).toString("base64") };
    expect(importInlineCredentials(ImportPhoneNumberSchema.parse({ provider: "telnyx", number: "+14155550123", ...telnyx })))
      .toEqual(telnyx);
    expect(importInlineCredentials(ImportPhoneNumberSchema.parse({
      provider: "telnyx", number: "+14155550123", providerAccountId: "telacct_2",
    }))).toBeNull();
    const exotel = { accountSid: "acmeindia1", apiKey: "exotel-key-fixture", apiToken: "exotel-token-fixture", region: "mumbai" };
    expect(importInlineCredentials(ImportPhoneNumberSchema.parse({ provider: "exotel", number: "+918047115777", ...exotel })))
      .toEqual(exotel);
    const cloudonix = { domain: "acme.cloudonix.net", apiKey: "cloudonix-api-key-fixture" };
    expect(importInlineCredentials(ImportPhoneNumberSchema.parse({ provider: "cloudonix", number: "+14155550123", ...cloudonix })))
      .toEqual(cloudonix);
    // A partial inline set is refused rather than completed from somewhere else.
    expect(ImportPhoneNumberSchema.safeParse({ provider: "exotel", number: "+918047115777", ...exotel, region: undefined }).success)
      .toBe(false);
  });

  it("keeps the committed capability matrix in step with the registry", async () => {
    const committed = await readFile(new URL("../../../docs/TELEPHONY_PROVIDER_CAPABILITY_MATRIX.md", import.meta.url), "utf8");
    expect(committed, "run `npm run telephony:matrix`").toBe(renderTelephonyCapabilityMatrix());
  });
});
