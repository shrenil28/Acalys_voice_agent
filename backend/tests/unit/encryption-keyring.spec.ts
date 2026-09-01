import { describe, expect, it } from "vitest";
import {
  EncryptionKeyring,
  UnknownKeyVersionError,
  parseKeyring,
} from "../../src/common/crypto/encryption-keyring.js";

/**
 * The keyring exists so the master key can ever be rotated.
 *
 * Before it, `keyVersion` was written as a hardcoded 1 and never read, so there was exactly one
 * key and no way to hold two -- replacing it would have made every stored ciphertext
 * permanently undecryptable. These tests are about the property that makes rotation safe:
 * a row names the key it needs, and nothing guesses.
 */

const KEY_1 = Buffer.alloc(32, 1).toString("base64");
const KEY_2 = Buffer.alloc(32, 2).toString("base64");
const KEY_3 = Buffer.alloc(32, 3).toString("base64");

describe("parseKeyring", () => {
  it("accepts a single legacy key as version 1", () => {
    const ring = parseKeyring({ masterKeyBase64: KEY_1 });
    expect(ring.activeVersion).toBe(1);
    expect(ring.versions()).toEqual([1]);
  });

  it("accepts additional versioned keys and an explicit active version", () => {
    const ring = parseKeyring({
      masterKeyBase64: KEY_1,
      additional: `2:${KEY_2},3:${KEY_3}`,
      activeVersion: 3,
    });
    expect(ring.activeVersion).toBe(3);
    expect(ring.versions()).toEqual([1, 2, 3]);
  });

  it("refuses an active version the keyring does not hold", () => {
    // The failure mode this prevents: booting with a write key nobody can decrypt later.
    expect(() => parseKeyring({ masterKeyBase64: KEY_1, activeVersion: 2 }))
      .toThrow(/active key version/i);
  });

  it("refuses a duplicate version", () => {
    expect(() => parseKeyring({ masterKeyBase64: KEY_1, additional: `2:${KEY_2},2:${KEY_3}` }))
      .toThrow(/duplicate/i);
    // Version 1 is the legacy key's own slot, so redeclaring it is the same collision.
    expect(() => parseKeyring({ masterKeyBase64: KEY_1, additional: `1:${KEY_2}` }))
      .toThrow(/duplicate/i);
  });

  it("refuses key material that is not exactly 32 bytes", () => {
    expect(() => parseKeyring({ masterKeyBase64: Buffer.alloc(16, 9).toString("base64") }))
      .toThrow(/32 bytes/i);
    expect(() => parseKeyring({ masterKeyBase64: KEY_1, additional: `2:${Buffer.alloc(31, 9).toString("base64")}` }))
      .toThrow(/32 bytes/i);
  });

  it("refuses a malformed entry rather than skipping it", () => {
    // Silently ignoring an unparsable entry would drop a key an operator believed was loaded,
    // and the damage only appears later, at a decrypt nobody can complete.
    for (const additional of ["2", "2:", ":abc", "x:" + KEY_2, `0:${KEY_2}`, `-1:${KEY_2}`, `1.5:${KEY_2}`]) {
      expect(() => parseKeyring({ masterKeyBase64: KEY_1, additional }), additional).toThrow();
    }
  });
});

describe("EncryptionKeyring", () => {
  const ring = parseKeyring({ masterKeyBase64: KEY_1, additional: `2:${KEY_2}`, activeVersion: 2 });

  it("hands back the exact key a version names", () => {
    expect(ring.keyFor(1)).not.toEqual(ring.keyFor(2));
    expect(ring.keyFor(2)).toEqual(ring.keyFor(ring.activeVersion));
  });

  it("raises a typed failure for a version it does not hold", () => {
    // Never "try another key": an unknown version is a configuration or corruption problem, and
    // guessing would turn it into a silent one.
    expect(() => ring.keyFor(99)).toThrow(UnknownKeyVersionError);
  });

  it("is a distinct failure class from malformed key material", () => {
    expect(() => ring.keyFor(99)).toThrow(UnknownKeyVersionError);
    expect(() => parseKeyring({ masterKeyBase64: "not-base64-at-all!!" })).not.toThrow(UnknownKeyVersionError);
  });

  it("exposes no key material through its own string form", () => {
    // Keyrings end up in error paths and diagnostics; the bytes must not travel with them.
    const printed = `${String(ring)} ${JSON.stringify(ring)}`;
    for (const key of [KEY_1, KEY_2]) {
      expect(printed).not.toContain(key);
      expect(printed).not.toContain(Buffer.from(key, "base64").toString("hex"));
    }
  });
});

describe("EncryptionKeyring construction guards", () => {
  it("rejects an empty ring", () => {
    expect(() => new EncryptionKeyring(new Map(), 1)).toThrow();
  });
});

describe("retiring a version", () => {
  it("lets the master key declare a version other than 1, so version 1 can cease to exist", () => {
    // Without this the final phase of a rotation is unreachable: CREDENTIAL_MASTER_KEY_BASE64
    // would always mean version 1, so a ring would always contain one, and the old key could
    // never actually be removed.
    const retired = parseKeyring({ masterKeyBase64: KEY_2, masterKeyVersion: 2 });
    expect(retired.versions()).toEqual([2]);
    expect(retired.activeVersion).toBe(2);
    expect(() => retired.keyFor(1)).toThrow(UnknownKeyVersionError);
  });

  it("defaults the active version to the master key's own version", () => {
    expect(parseKeyring({ masterKeyBase64: KEY_2, masterKeyVersion: 2 }).activeVersion).toBe(2);
  });

  it("still refuses a duplicate when an additional key repeats the master's version", () => {
    expect(() => parseKeyring({
      masterKeyBase64: KEY_2, masterKeyVersion: 2, additional: `2:${KEY_1}`,
    })).toThrow(/duplicate/i);
  });

  it("rejects a master key version that is not a positive integer", () => {
    for (const version of [0, -1, 1.5, Number.NaN]) {
      expect(() => parseKeyring({ masterKeyBase64: KEY_1, masterKeyVersion: version })).toThrow();
    }
  });
});
