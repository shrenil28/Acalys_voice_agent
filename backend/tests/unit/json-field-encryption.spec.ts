import { createDecipheriv, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  encryptJsonPaths,
  JsonFieldEncryptionError,
  validateEncryptedJsonPaths,
} from "../../src/common/security/json-field-encryption.js";

const credential = {
  id: "credential_1",
  secret: "request-encryption-secret",
  secretVersion: 7,
  encryptionEnabled: true,
};

describe("platform JSON field encryption", () => {
  it("encrypts object and array paths with path-bound, versioned AEAD envelopes", () => {
    const input = { message: { customers: [{ number: "+14155550100", name: "Ada" }] } };
    const output = encryptJsonPaths(input, ["$.message.customers.0.number"], credential) as any;
    expect(input.message.customers[0]!.number).toBe("+14155550100");
    expect(JSON.stringify(output)).not.toContain("+14155550100");
    expect(output.message.customers[0].name).toBe("Ada");
    const envelope = output.message.customers[0].number.$acalysEncrypted;
    expect(envelope).toMatchObject({
      version: 1, algorithm: "A256GCM", keyId: "credential_1", keyVersion: 7,
    });

    const key = Buffer.from(hkdfSync(
      "sha256",
      Buffer.from(credential.secret),
      Buffer.from("acalys-runtime-tool-field"),
      Buffer.from("v1"),
      32,
    ));
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64url"));
    decipher.setAAD(Buffer.from("message.customers.0.number"));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
    expect(Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64url")), decipher.final(),
    ]).toString("utf8")).toBe(JSON.stringify("+14155550100"));
  });

  it("refuses missing, prototype, duplicate and overlapping paths", () => {
    expect(() => encryptJsonPaths({ customer: {} }, ["customer.number"], credential))
      .toThrowError(JsonFieldEncryptionError);
    expect(validateEncryptedJsonPaths(["__proto__.polluted"])).toBe(false);
    expect(validateEncryptedJsonPaths(["customer.number", "$.customer.number"])).toBe(false);
    expect(validateEncryptedJsonPaths(["customer", "customer.number"])).toBe(false);
  });

  it("requires a credential explicitly enabled for request encryption", () => {
    expect(() => encryptJsonPaths(
      { secret: "plaintext" },
      ["secret"],
      { ...credential, encryptionEnabled: false },
    )).toThrowError("encryption_not_enabled");
  });
});
