import { describe, expect, it } from "vitest";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { toolVersionHeaderAad } from "../../src/modules/tools/tool-version-integrity.js";

/**
 * What actually binds a published Tool version's header to that version.
 *
 * This file exists because a check was REMOVED. The runtime used to compare the frozen
 * snapshot's `encryptedValueHash` against a hash of the live ciphertext, which made key
 * rotation and published Tool versions mutually exclusive: re-encrypting the same plaintext
 * under a new key changes the ciphertext, IV, tag and key version, and the version then
 * rejected its own headers.
 *
 * Removing a security check needs proof that nothing is lost. The claim is that
 * `toolVersionHeaderAad` already provides the binding, because AES-GCM authenticates the AAD
 * and the AAD names the organization, the Tool, the VERSION and the header row. Every tamper
 * the removed comparison claimed to catch is attempted below.
 */

const encryption = new EncryptionService();

const IDENTITY = { orgId: "org_1", toolId: "tool_1", versionId: "ver_1", headerId: "hdr_1" };
const aadFor = (identity: typeof IDENTITY) =>
  toolVersionHeaderAad(identity.orgId, identity.toolId, identity.versionId, identity.headerId);

const SECRET = "Bearer sk-live-tool-header-value";

describe("the AAD binds a header ciphertext to exactly one place", () => {
  const sealed = encryption.encrypt(SECRET, aadFor(IDENTITY));

  it("decrypts in the place it was sealed for", () => {
    expect(encryption.decrypt(sealed, aadFor(IDENTITY))).toBe(SECRET);
  });

  it.each([
    ["another organization", { ...IDENTITY, orgId: "org_2" }],
    ["another Tool", { ...IDENTITY, toolId: "tool_2" }],
    ["another VERSION of the same Tool", { ...IDENTITY, versionId: "ver_2" }],
    ["another header row of the same version", { ...IDENTITY, headerId: "hdr_2" }],
  ])("refuses to decrypt when moved to %s", (_label, moved) => {
    // Each of these is a "header swapped underneath a frozen version" that the removed
    // envelope-hash comparison was said to catch. Authentication fails first.
    expect(() => encryption.decrypt(sealed, aadFor(moved))).toThrow();
  });

  it("refuses a ciphertext whose bytes were altered in place", () => {
    const tampered = { ...sealed, ciphertext: `${sealed.ciphertext.slice(0, -2)}AA` };
    expect(() => encryption.decrypt(tampered, aadFor(IDENTITY))).toThrow();
  });

  it("refuses a tag or IV lifted from a different sealing", () => {
    const other = encryption.encrypt("a different value", aadFor(IDENTITY));
    expect(() => encryption.decrypt({ ...sealed, tag: other.tag }, aadFor(IDENTITY))).toThrow();
    expect(() => encryption.decrypt({ ...sealed, iv: other.iv }, aadFor(IDENTITY))).toThrow();
  });
});

describe("what the removed comparison actually protected against", () => {
  it("could only be defeated by someone holding the encryption key", () => {
    // Producing a DIFFERENT value that satisfies the same AAD requires the key. Anyone holding
    // it can read every secret in the system directly, so the comparison bought no protection
    // against them -- and the snapshot hash it was recorded in is an unkeyed SHA-256 that the
    // same actor could recompute anyway.
    const substituted = encryption.encrypt("an attacker's replacement value", aadFor(IDENTITY));
    expect(encryption.decrypt(substituted, aadFor(IDENTITY))).toBe("an attacker's replacement value");
    // Which is exactly why confidentiality here rests on the key, not on a hash beside it.
  });

  it("re-encrypting the same value keeps the binding and changes the envelope", () => {
    // The case that motivated the removal: rotation preserves the AAD, so the header still
    // belongs to its version -- while every field the old comparison hashed has changed.
    const first = encryption.encrypt(SECRET, aadFor(IDENTITY));
    const second = encryption.encrypt(SECRET, aadFor(IDENTITY));
    expect(second.ciphertext).not.toBe(first.ciphertext);
    expect(second.iv).not.toBe(first.iv);
    expect(encryption.decrypt(second, aadFor(IDENTITY))).toBe(SECRET);
  });
});
