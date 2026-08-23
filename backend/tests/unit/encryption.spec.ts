import { describe, expect, it } from "vitest";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";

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
});
