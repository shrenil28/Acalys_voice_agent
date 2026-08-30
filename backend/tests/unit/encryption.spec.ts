import { describe, expect, it } from "vitest";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { UnknownKeyVersionError, parseKeyring } from "../../src/common/crypto/encryption-keyring.js";

const KEY_1 = Buffer.alloc(32, 1).toString("base64");
const KEY_2 = Buffer.alloc(32, 2).toString("base64");

describe("credential envelope encryption", () => {
  it("round trips with the same AAD without exposing plaintext in ciphertext", () => {
    const service = new EncryptionService();
    const encrypted = service.encrypt("super-secret-value", "org_1:assistant_1");
    expect(encrypted.ciphertext).not.toContain("super-secret-value");
    expect(service.decrypt(encrypted, "org_1:assistant_1")).toBe("super-secret-value");
  });

  it("fails closed when ciphertext is replayed under a different tenant/resource AAD", () => {
    const service = new EncryptionService();
    const encrypted = service.encrypt("secret", "org_A:assistant_A");
    expect(() => service.decrypt(encrypted, "org_B:assistant_A")).toThrow();
    expect(() => service.decrypt(encrypted, "org_A:assistant_B")).toThrow();
  });

  it("uses a fresh IV for equal plaintext", () => {
    const service = new EncryptionService();
    const first = service.encrypt("same", "aad");
    const second = service.encrypt("same", "aad");
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext === second.ciphertext && first.tag === second.tag).toBe(false);
  });

  it("stamps the active key version rather than a literal", () => {
    const v1 = EncryptionService.withKeyring(parseKeyring({ masterKeyBase64: KEY_1 }));
    const v2 = EncryptionService.withKeyring(parseKeyring({
      masterKeyBase64: KEY_1, additional: `2:${KEY_2}`, activeVersion: 2,
    }));
    expect(v1.encrypt("secret", "aad").keyVersion).toBe(1);
    expect(v2.encrypt("secret", "aad").keyVersion).toBe(2);
  });

  it("decrypts a row under the version the row records, not the active one", () => {
    // The rotation property: after the write key moves to 2, every v1 row must still open.
    const before = EncryptionService.withKeyring(parseKeyring({ masterKeyBase64: KEY_1 }));
    const legacy = before.encrypt("older-secret", "org_1:cred_1");
    expect(legacy.keyVersion).toBe(1);

    const after = EncryptionService.withKeyring(parseKeyring({
      masterKeyBase64: KEY_1, additional: `2:${KEY_2}`, activeVersion: 2,
    }));
    expect(after.decrypt(legacy, "org_1:cred_1")).toBe("older-secret");
    expect(after.encrypt("newer-secret", "org_1:cred_1").keyVersion).toBe(2);
  });

  it("refuses a version the deployment no longer holds instead of guessing", () => {
    // Retiring a key while a row still needs it must be loud. Falling back to the active key
    // would report this as corrupt ciphertext and send an operator hunting damaged rows.
    const before = EncryptionService.withKeyring(parseKeyring({ masterKeyBase64: KEY_1 }));
    const legacy = before.encrypt("stranded", "aad");
    const retired = EncryptionService.withKeyring(parseKeyring({
      masterKeyBase64: KEY_2, activeVersion: 1,
    }));
    // KEY_2 now occupies version 1, so the tag check must fail rather than silently returning
    // something -- and a genuinely absent version must fail as UnknownKeyVersionError.
    expect(() => retired.decrypt(legacy, "aad")).toThrow();
    expect(() => retired.decrypt({ ...legacy, keyVersion: 7 }, "aad")).toThrow(UnknownKeyVersionError);
  });

  it("keeps an unknown version distinct from a tampered ciphertext", () => {
    const service = EncryptionService.withKeyring(parseKeyring({
      masterKeyBase64: KEY_1, additional: `2:${KEY_2}`, activeVersion: 2,
    }));
    const encrypted = service.encrypt("secret", "aad");
    expect(() => service.decrypt({ ...encrypted, keyVersion: 42 }, "aad")).toThrow(UnknownKeyVersionError);
    // A real row under a real key, with damaged bytes, is the other failure class.
    const tampered = { ...encrypted, ciphertext: Buffer.from("garbage").toString("base64url") };
    expect(() => service.decrypt(tampered, "aad")).not.toThrow(UnknownKeyVersionError);
    expect(() => service.decrypt(tampered, "aad")).toThrow();
  });

  it("exposes the active version so a backfill knows its target", () => {
    const service = EncryptionService.withKeyring(parseKeyring({
      masterKeyBase64: KEY_1, additional: `2:${KEY_2}`, activeVersion: 2,
    }));
    expect(service.activeKeyVersion).toBe(2);
  });
});
