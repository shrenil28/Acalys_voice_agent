import { describe, expect, it } from "vitest";
import {
  counterForTime,
  decodeBase32,
  encodeBase32,
  generateTotpSecret,
  otpauthUri,
  totpCodeForCounter,
  verifyTotp,
} from "../../src/modules/auth/mfa/totp.js";

/**
 * Production readiness R3, slice 5.
 *
 * The implementation is checked against RFC 6238's own published test vectors, so "this is TOTP" is a
 * demonstrated fact rather than a claim about a dependency. Any authenticator app computes the same codes
 * from the same secret and clock.
 */

/** RFC 6238 Appendix B: the SHA-1 vectors, whose shared secret is the ASCII digits 1..0 twice. */
const RFC_SECRET = encodeBase32(Buffer.from("12345678901234567890", "ascii"));
const RFC_VECTORS: Array<[epochSeconds: number, code: string]> = [
  [59, "94287082"],
  [1_111_111_109, "07081804"],
  [1_111_111_111, "14050471"],
  [1_234_567_890, "89005924"],
  [2_000_000_000, "69279037"],
  [20_000_000_000, "65353130"],
];

describe("the algorithm itself", () => {
  it.each(RFC_VECTORS)("matches RFC 6238 at T=%i", (epochSeconds, expected) => {
    const step = counterForTime(epochSeconds * 1000);
    expect(totpCodeForCounter(decodeBase32(RFC_SECRET), step, 8)).toBe(expected);
  });

  it("round-trips base32, which is how a secret is typed by hand", () => {
    const bytes = Buffer.from("12345678901234567890", "ascii");
    expect(decodeBase32(encodeBase32(bytes)).equals(bytes)).toBe(true);
    // Authenticator apps show secrets in groups; whitespace and case must not matter.
    expect(decodeBase32(encodeBase32(bytes).toLowerCase().replace(/(.{4})/gu, "$1 ")).equals(bytes)).toBe(true);
  });

  it("issues a 160-bit secret, as RFC 4226 recommends", () => {
    expect(decodeBase32(generateTotpSecret())).toHaveLength(20);
    expect(generateTotpSecret()).not.toBe(generateTotpSecret());
  });
});

describe("verifying a code", () => {
  const secret = RFC_SECRET;
  const now = 1_700_000_000_000;
  const step = counterForTime(now);
  const codeFor = (offset: number) => totpCodeForCounter(decodeBase32(secret), step + offset);

  it("accepts the current code and reports which step it belongs to", () => {
    expect(verifyTotp({ secret, code: codeFor(0), nowMs: now })).toEqual({ valid: true, step });
  });

  it("tolerates one step of drift in each direction, and no more", () => {
    expect(verifyTotp({ secret, code: codeFor(-1), nowMs: now })).toEqual({ valid: true, step: step - 1 });
    expect(verifyTotp({ secret, code: codeFor(1), nowMs: now })).toEqual({ valid: true, step: step + 1 });
    expect(verifyTotp({ secret, code: codeFor(-2), nowMs: now })).toEqual({ valid: false });
    expect(verifyTotp({ secret, code: codeFor(2), nowMs: now })).toEqual({ valid: false });
  });

  it("refuses a code from a step already spent, so one cannot be used twice", () => {
    // The whole point of recording the step: a code read over a shoulder is useless seconds later.
    expect(verifyTotp({ secret, code: codeFor(0), nowMs: now, minStep: step })).toEqual({ valid: false });
    expect(verifyTotp({ secret, code: codeFor(-1), nowMs: now, minStep: step - 1 })).toEqual({ valid: false });
    expect(verifyTotp({ secret, code: codeFor(1), nowMs: now, minStep: step })).toEqual({ valid: true, step: step + 1 });
  });

  it("refuses anything that is not six digits, without consulting the secret", () => {
    for (const code of ["", "12345", "1234567", "abcdef", "12 34 56", "-12345"]) {
      expect(verifyTotp({ secret, code, nowMs: now }), code).toEqual({ valid: false });
    }
  });

  it("refuses a malformed secret rather than throwing", () => {
    expect(verifyTotp({ secret: "not base32!", code: "123456", nowMs: now })).toEqual({ valid: false });
  });
});

describe("the enrolment URI", () => {
  it("carries what an authenticator app needs, and nothing else", () => {
    const uri = otpauthUri({ secret: "JBSWY3DPEHPK3PXP", account: "person@example.com", issuer: "Acalys" });
    expect(uri).toContain("otpauth://totp/Acalys%3Aperson%40example.com?");
    expect(uri).toContain("secret=JBSWY3DPEHPK3PXP");
    expect(uri).toContain("algorithm=SHA1");
    expect(uri).toContain("digits=6");
    expect(uri).toContain("period=30");
  });
});
