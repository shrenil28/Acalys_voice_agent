import { describe, expect, it } from "vitest";
import { ImportPhoneNumberSchema, UpdatePhoneNumberSchema, PhoneNumberListSchema } from "../../src/modules/phone-numbers/phone-number.schemas.js";
import { requiredPhoneRevision } from "../../src/modules/phone-numbers/phone-number.controller.js";
import { presentPhoneNumber } from "../../src/modules/phone-numbers/phone-number.service.js";
import { phoneNumberSecretAad } from "../../src/modules/phone-numbers/phone-number-secret.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { encryptedDomain } from "../../src/common/crypto/encrypted-domain-registry.js";
import { permissionsForRole } from "../../src/common/security/permissions.js";
import { PHONE_NUMBER_SCHEMAS } from "../../src/openapi/phone-number.openapi.js";
import { hasConcurrencyHeadroom } from "../../src/modules/calls/inbound-admission.service.js";

const twilio = { provider: "twilio", number: "+14155550123", accountSid: `AC${"a".repeat(32)}`, authToken: "test-provider-secret" };

describe("Phone number registration boundary", () => {
  it("requires real provider-specific credential input and canonical E.164", () => {
    expect(ImportPhoneNumberSchema.parse(twilio)).toMatchObject({ label: "", smsEnabled: false });
    for (const number of ["4155550123", "+012345678", "+1", "+1415\n5550123", "+1234567890123456"]) {
      expect(ImportPhoneNumberSchema.safeParse({ ...twilio, number }).success).toBe(false);
    }
    expect(ImportPhoneNumberSchema.safeParse({ ...twilio, authToken: "" }).success).toBe(false);
    expect(ImportPhoneNumberSchema.safeParse({ ...twilio, accountSid: "AC123" }).success).toBe(false);
    // Telnyx needs its signing public key too, or the number's events could never be verified.
    const publicKey = Buffer.alloc(32, 7).toString("base64");
    const apiKey = `KEY${"a".repeat(40)}`;
    expect(ImportPhoneNumberSchema.safeParse({ provider: "telnyx", number: twilio.number, apiKey, publicKey }).success).toBe(true);
    expect(ImportPhoneNumberSchema.safeParse({ provider: "telnyx", number: twilio.number, apiKey }).success).toBe(false);
    expect(ImportPhoneNumberSchema.safeParse({ provider: "telnyx", number: twilio.number, providerAccountId: "telacct_1" }).success).toBe(true);
    expect(ImportPhoneNumberSchema.safeParse({ provider: "telnyx", number: twilio.number, apiKey: "token", publicKey }).success).toBe(false);
  });

  it("takes a Twilio credential source from exactly one of an account reference or inline credentials", () => {
    const { accountSid, authToken, ...withoutCredentials } = twilio;
    expect(ImportPhoneNumberSchema.parse({ ...withoutCredentials, providerAccountId: "telacct_1" }))
      .toMatchObject({ providerAccountId: "telacct_1" });
    expect(ImportPhoneNumberSchema.safeParse({ ...twilio, providerAccountId: "telacct_1" }).success).toBe(false);
    expect(ImportPhoneNumberSchema.safeParse({ ...withoutCredentials, providerAccountId: "telacct_1", authToken }).success)
      .toBe(false);
    expect(ImportPhoneNumberSchema.safeParse(withoutCredentials).success).toBe(false);
    expect(ImportPhoneNumberSchema.safeParse({ ...withoutCredentials, accountSid }).success).toBe(false);
    expect(ImportPhoneNumberSchema.safeParse({ ...withoutCredentials, providerAccountId: "" }).success).toBe(false);
  });

  it("rejects spoofed ownership, activation, provider drift and invented provisioning", () => {
    for (const extra of [{ orgId: "foreign" }, { status: "active" }, { id: "chosen" }, { revision: 4 }]) {
      expect(ImportPhoneNumberSchema.safeParse({ ...twilio, ...extra }).success).toBe(false);
    }
    expect(ImportPhoneNumberSchema.safeParse({ provider: "acalys", areaCode: "415" }).success).toBe(false);
    expect(ImportPhoneNumberSchema.safeParse({ provider: "telnyx", number: twilio.number, apiKey: "token", authToken: "extra" }).success).toBe(false);
    expect(UpdatePhoneNumberSchema.safeParse({ provider: "vonage" }).success).toBe(false);
    expect(UpdatePhoneNumberSchema.safeParse({}).success).toBe(false);
  });

  it("requires strong, bounded revision preconditions", () => {
    expect(requiredPhoneRevision('"42"')).toBe(42);
    for (const value of [undefined, "*", 'W/"1"', '"0"', '"1", "2"', '"9007199254740992"']) {
      expect(() => requiredPhoneRevision(value)).toThrow();
    }
  });

  it("bounds list queries and accepts historical cursor identities", () => {
    expect(PhoneNumberListSchema.parse({ after: "phone_fixture_1" })).toMatchObject({ limit: 100 });
    for (const limit of [0, 101, "NaN", 1.5]) expect(PhoneNumberListSchema.safeParse({ limit }).success).toBe(false);
    // Lifecycle filter: a deduplicated closed list; `released` is never listable.
    expect(PhoneNumberListSchema.parse({ lifecycle: "releasing, release_blocked,releasing" }).lifecycle)
      .toEqual(["releasing", "release_blocked"]);
    expect(PhoneNumberListSchema.parse({}).lifecycle).toBeUndefined();
    for (const lifecycle of ["released", "", "active,bogus", "ACTIVE"]) {
      expect(PhoneNumberListSchema.safeParse({ lifecycle }).success).toBe(false);
    }
  });

  it("binds encrypted credentials to the exact tenant and number, with rotation coverage", () => {
    const service = new EncryptionService();
    // Legacy envelopes are no longer written, but migration and teardown still read them.
    const value = JSON.stringify({ accountSid: twilio.accountSid, authToken: twilio.authToken });
    const encrypted = service.encrypt(value, phoneNumberSecretAad("org_a", "pn_a"));
    expect(service.decrypt(encrypted, phoneNumberSecretAad("org_a", "pn_a"))).toBe(value);
    expect(() => service.decrypt(encrypted, phoneNumberSecretAad("org_b", "pn_a"))).toThrow();
    expect(() => service.decrypt(encrypted, phoneNumberSecretAad("org_a", "pn_b"))).toThrow();
    const domain = encryptedDomain("phone_number_provider_secret");
    expect(domain.aad({ org_id: "org_a", id: "pn_a" })).toBe(phoneNumberSecretAad("org_a", "pn_a"));
    expect(domain.table).toBe("phone_numbers");
  });

  it("never presents secret material, ciphertext or org identity", () => {
    const presented = presentPhoneNumber({ id: "pn_test", orgId: "org_a", provider: "twilio", number: twilio.number,
      sipUri: null, name: "Support", revision: 1, registrationStatus: "requires_setup", smsEnabled: false,
      providerSecretCiphertext: "ciphertext", providerSecretIv: "iv", providerSecretTag: "tag", providerSecretKeyVersion: 1,
      server: { url: "", timeoutSeconds: 20, headerNames: [], messages: [], networkPolicy: { staticEgressEnabled: false } },
      serverCredentialId: null, inboundAssistantId: null, inboundSquadId: null,
      fallbackDestination: "",
      carrierProvisioningStatus: "not_provisioned", carrierDesiredRevision: null,
      carrierObservedRevision: null, carrierFailureCode: null, carrierReconciledAt: null,
      carrierOwnedVoiceUrl: null, carrierOwnedStatusCallback: null, carrierOwnedConnectionId: null, carrierOwnedSmsUrl: null,
      telephonySipBindingId: null, deletionRequestedAt: null, deprovisionedAt: null,
      telephonyProviderAccountId: null, releaseFailureCode: null, releaseFailureRetryable: null,
      lifecycle: "connecting",
      deletedAt: null, createdAt: new Date(0), updatedAt: new Date(0) });
    expect(presented.hasProviderCredentials).toBe(true);
    // Reachability is reported, and it is a different answer from `status`. A number can hold
    // credentials and still be unreachable because its carrier webhook names another vendor.
    expect(presented.telephony).toEqual({ status: "not_provisioned", failureCode: null, routing: { sipHost: null, trunkSid: null } });
    expect(presented.lifecycle).toBe("connecting");
    expect(presented.release).toBeNull();
    // Pinned deliberately: a key appearing here that nobody added on purpose is how secret
    // material or tenant identity reaches a response. `inboundTarget` and `fallbackDestination`
    // are configuration the customer wrote and must be able to read back; neither carries a
    // secret, and the header VALUES behind `server` are not presented at all. `smsCapability` is
    // capability facts about the number, never a credential.
    expect(Object.keys(presented).sort()).toEqual(["createdAt", "fallbackDestination", "hasProviderCredentials", "id", "inboundTarget", "label", "lifecycle", "number", "provider", "providerAccountId", "release", "revision", "server", "smsCapability", "smsEnabled", "status", "telephony", "updatedAt"].sort());
  });

  it("limits credential-bearing registration to owners and admins", () => {
    expect(permissionsForRole("admin")).toContain("phone_number:write");
    for (const role of ["editor", "viewer", "billing"] as const) {
      expect(permissionsForRole(role)).not.toContain("phone_number:write");
    }
  });

  it("documents credentials as write-only in every import variant", () => {
    const schema = PHONE_NUMBER_SCHEMAS.PhoneNumberRegistrationInput;
    const variants = schema.oneOf ?? schema.anyOf;
    expect(variants).toHaveLength(8);
    for (const variant of variants) {
      for (const field of ["authToken", "apiKey", "apiToken", "apiSecret", "accountSid", "publicKey", "authId", "inboundPassword", "outboundPassword"]) {
        if (variant.properties[field]) expect(variant.properties[field].writeOnly).toBe(true);
      }
    }
    // Exotel's token in particular: the one credential field no earlier carrier used.
    const exotel = variants.find((variant: any) => variant.properties.provider?.const === "exotel");
    expect(exotel.properties.apiToken.writeOnly).toBe(true);
    expect(exotel.properties.region.writeOnly).toBeUndefined();
  });
});

describe("inbound concurrency headroom", () => {
  it("treats the limit as a ceiling, not a threshold to exceed", () => {
    // A limit of 2 means two concurrent calls, not three. Getting this off by one would let
    // every organization run one call more than it is entitled to, on every deployment.
    expect(hasConcurrencyHeadroom(2, 0)).toBe(true);
    expect(hasConcurrencyHeadroom(2, 1)).toBe(true);
    expect(hasConcurrencyHeadroom(2, 2)).toBe(false);
    expect(hasConcurrencyHeadroom(2, 3)).toBe(false);
  });

  it("refuses everything when the limit is zero", () => {
    // Not reachable through the API today, but it is the shape of suspending an organization
    // and must not read as "unlimited".
    expect(hasConcurrencyHeadroom(0, 0)).toBe(false);
  });
});
