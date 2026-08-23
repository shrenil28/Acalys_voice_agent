import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { env } from "../../config/env.js";

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashIp(ip: string | undefined): string | null {
  if (!ip) return null;
  // Session metadata needs stable correlation without turning client IPs into a reversible
  // lookup table. Derive purpose-specific key material first so credential encryption and
  // metadata fingerprinting never reuse the same effective key across primitives.
  const masterKey = Buffer.from(env().CREDENTIAL_MASTER_KEY_BASE64, "base64");
  const key = Buffer.from(hkdfSync(
    "sha256",
    masterKey,
    Buffer.from("acalys:key-derivation:v1", "utf8"),
    Buffer.from("session-ip-fingerprint", "utf8"),
    32,
  ));
  return createHmac("sha256", key)
    .update("acalys:session-ip-fingerprint:v1\0", "utf8")
    .update(ip, "utf8")
    .digest("base64url");
}
