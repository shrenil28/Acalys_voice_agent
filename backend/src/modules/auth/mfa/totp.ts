import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Time-based one-time passwords, RFC 6238 (which is RFC 4226 counting time steps).
 *
 * Implemented here rather than taken from a dependency: the algorithm is thirty lines, every authenticator
 * app implements the same one, and the RFC publishes test vectors -- so this can be proven correct rather
 * than trusted. A second-factor verifier is not somewhere to inherit an unaudited supply chain.
 */

/** Thirty seconds, as every authenticator app assumes. */
export const TOTP_STEP_SECONDS = 30;
/** Six digits, as every authenticator app displays. */
export const TOTP_DIGITS = 6;
/**
 * One step either side. Clocks drift and people type slowly; two extra steps is the usual compromise
 * between that and handing an attacker a wider window.
 */
export const TOTP_WINDOW_STEPS = 1;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Base32 (RFC 4648, no padding): what authenticator apps accept when a secret is typed by hand. */
export function encodeBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function decodeBase32(secret: string): Buffer {
  const normalized = secret.replace(/=+$/u, "").replace(/\s+/gu, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error("secret is not valid base32");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 20 random bytes: the SHA-1 block size RFC 4226 recommends, and what authenticator apps expect. */
export function generateTotpSecret(): string {
  return encodeBase32(randomBytes(20));
}

/** The code for one counter value. Exported so the RFC 6238 vectors can be checked directly. */
export function totpCodeForCounter(secret: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const message = Buffer.alloc(8);
  // The counter is 64-bit; JavaScript numbers are exact to 2^53, and a 30-second step does not reach that
  // until long after the sun does something else, so the high word is written from a BigInt for correctness.
  message.writeBigUInt64BE(BigInt(counter));

  const digest = createHmac("sha1", secret).update(message).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = ((digest[offset]! & 0x7f) << 24)
    | ((digest[offset + 1]! & 0xff) << 16)
    | ((digest[offset + 2]! & 0xff) << 8)
    | (digest[offset + 3]! & 0xff);
  return (binary % 10 ** digits).toString().padStart(digits, "0");
}

export function counterForTime(nowMs: number, stepSeconds = TOTP_STEP_SECONDS): number {
  return Math.floor(nowMs / 1000 / stepSeconds);
}

export type TotpVerification =
  /** `step` is the counter the code belongs to: the caller stores it so the same code cannot be replayed. */
  | { valid: true; step: number }
  | { valid: false };

/**
 * Checks a code against the current step and one either side.
 *
 * `minStep` refuses a code from a step already spent. Without it a code stays usable for its whole window,
 * so someone who reads it over a shoulder -- or off a phished page -- can use it again seconds later.
 */
export function verifyTotp(input: {
  secret: string;
  code: string;
  nowMs: number;
  minStep?: number | null;
  windowSteps?: number;
  digits?: number;
  stepSeconds?: number;
}): TotpVerification {
  const digits = input.digits ?? TOTP_DIGITS;
  const stepSeconds = input.stepSeconds ?? TOTP_STEP_SECONDS;
  const window = input.windowSteps ?? TOTP_WINDOW_STEPS;
  const candidate = input.code.replace(/\s+/gu, "");
  if (!new RegExp(`^[0-9]{${digits}}$`, "u").test(candidate)) return { valid: false };

  let secret: Buffer;
  try {
    secret = decodeBase32(input.secret);
  } catch {
    return { valid: false };
  }

  const current = counterForTime(input.nowMs, stepSeconds);
  for (let offset = -window; offset <= window; offset += 1) {
    const step = current + offset;
    if (step < 0) continue;
    // A step at or before the last accepted one is spent, whatever the code says.
    if (input.minStep !== null && input.minStep !== undefined && step <= input.minStep) continue;

    const expected = totpCodeForCounter(secret, step, digits);
    // Constant-time: a length check first, because timingSafeEqual throws on a mismatch.
    if (expected.length === candidate.length && timingSafeEqual(Buffer.from(expected), Buffer.from(candidate))) {
      return { valid: true, step };
    }
  }
  return { valid: false };
}

/** The URI an authenticator app reads from a QR code. The secret is in it, so it is shown once and never stored. */
export function otpauthUri(input: { secret: string; account: string; issuer: string }): string {
  const label = encodeURIComponent(`${input.issuer}:${input.account}`);
  const params = new URLSearchParams({
    secret: input.secret,
    issuer: input.issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
