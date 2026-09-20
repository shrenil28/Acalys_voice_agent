import { describe, expect, it } from "vitest";
import { BACKUP_CODE_LENGTH, generateBackupCode, normalizeBackupCode } from "../../src/modules/auth/mfa/backup-codes.js";

/**
 * Production readiness R3, slice 5.
 *
 * These exist because the first implementation produced EMPTY codes: it fed a base64url string to
 * Buffer.from(value, "hex"), which parses almost nothing. Ten identical empty recovery codes were written,
 * and only a unique index made it visible. A property nobody tests is a property nobody has.
 */
describe("recovery codes", () => {
  it("is the right length, and made only of unambiguous characters", () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generateBackupCode();
      expect(code).toHaveLength(BACKUP_CODE_LENGTH);
      // Base32: no 0/O, no 1/I/l to mistype off a printout.
      expect(code).toMatch(/^[A-Z2-7]{10}$/);
    }
  });

  it("never repeats itself", () => {
    const codes = new Set(Array.from({ length: 500 }, () => generateBackupCode()));
    // Fifty bits: five hundred draws colliding would mean the randomness is broken, not unlucky.
    expect(codes.size).toBe(500);
  });

  it("is never empty, which is the bug these tests were written for", () => {
    const codes = Array.from({ length: 100 }, () => generateBackupCode());
    expect(codes.filter((code) => code.trim().length === 0)).toHaveLength(0);
  });

  it("accepts a code back the way a person would type it", () => {
    expect(normalizeBackupCode(" abcd-efgh-ij ")).toBe("ABCDEFGHIJ");
    expect(normalizeBackupCode("ABCDEFGHIJ")).toBe("ABCDEFGHIJ");
  });
});
