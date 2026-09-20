import { randomBytes } from "node:crypto";
import { encodeBase32 } from "./totp.js";

/**
 * Recovery codes: the way back in when the phone is gone.
 *
 * Ten base32 characters is fifty bits of randomness -- far past guessing, and still readable off a printout.
 * Base32 avoids the pairs people mistype: no 0/O, no 1/I/l.
 */
export const BACKUP_CODE_LENGTH = 10;

export function generateBackupCode(): string {
  // Drawn from raw bytes. An earlier version fed a base64url string to Buffer.from(..., "hex"), which parses
  // almost nothing and produced EMPTY codes that all hashed alike -- ten identical useless recovery codes.
  // Tests below now pin the shape and the distinctness rather than leaving a unique index to catch it.
  return encodeBase32(randomBytes(BACKUP_CODE_LENGTH)).slice(0, BACKUP_CODE_LENGTH);
}

/** People write these down and type them back with spaces, dashes and whatever case they like. */
export function normalizeBackupCode(value: string): string {
  return value.replace(/[\s-]/gu, "").toUpperCase();
}
