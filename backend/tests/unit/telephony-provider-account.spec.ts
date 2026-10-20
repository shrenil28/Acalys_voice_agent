import { describe, expect, it } from "vitest";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { encryptedDomain } from "../../src/common/crypto/encrypted-domain-registry.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import {
  CreateTelephonyProviderAccountSchema,
  RotateTelephonyProviderAccountSchema,
  parseTelephonyProviderCredentials,
  serializeTelephonyProviderCredentials,
} from "../../src/modules/telephony-provider-accounts/telephony-provider-account.schemas.js";

const credentials = { accountSid: `AC${"a".repeat(32)}`, authToken: "carrier-secret" };

describe("telephony provider account contracts", () => {
  it("accepts one explicit provider credential shape and rejects unknown fields", () => {
    const created = CreateTelephonyProviderAccountSchema.parse({
      provider: "twilio",
      name: "Primary carrier",
      credentials,
    });
    expect(parseTelephonyProviderCredentials("twilio", 1, serializeTelephonyProviderCredentials(created)))
      .toEqual(credentials);
    expect(() => CreateTelephonyProviderAccountSchema.parse({
      provider: "twilio",
      name: "Primary carrier",
      credentials: { ...credentials, unexpected: "not stored" },
    })).toThrow();
    expect(() => RotateTelephonyProviderAccountSchema.parse({
      provider: "telnyx",
      credentials: { apiKey: "uncertified" },
    })).toThrow();
  });

  it("rejects names whose normalized uniqueness key would exceed the stored bound", () => {
    expect(() => CreateTelephonyProviderAccountSchema.parse({
      provider: "twilio",
      name: "ﷺ".repeat(120),
      credentials,
    })).toThrow();
    expect(CreateTelephonyProviderAccountSchema.parse({
      provider: "twilio",
      name: "a".repeat(120),
      credentials,
    }).name).toHaveLength(120);
  });

  it("binds ciphertext to both tenant and account identity", () => {
    const encryption = new EncryptionService();
    const aad = telephonyProviderAccountSecretAad("org_a", "telacct_a");
    const sealed = encryption.encrypt(JSON.stringify(credentials), aad);
    expect(encryption.decrypt(sealed, aad)).toBe(JSON.stringify(credentials));
    expect(() => encryption.decrypt(
      sealed,
      telephonyProviderAccountSecretAad("org_b", "telacct_a"),
    )).toThrow();
    expect(() => encryption.decrypt(
      sealed,
      telephonyProviderAccountSecretAad("org_a", "telacct_b"),
    )).toThrow();
  });

  it("is registered as a nullable master-key rotation domain", () => {
    const domain = encryptedDomain("telephony_provider_account_secret");
    expect(domain.table).toBe("telephony_provider_accounts");
    expect(domain.keyVersionColumn).toBe("encryption_key_version");
    expect(domain.nullable).toBe(true);
    expect(domain.aad({ org_id: "org_a", id: "telacct_a" }))
      .toBe(telephonyProviderAccountSecretAad("org_a", "telacct_a"));
  });
});
