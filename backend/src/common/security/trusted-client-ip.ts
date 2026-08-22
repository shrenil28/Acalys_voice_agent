import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";
import { env } from "../../config/env.js";

export const CLIENT_IP_HEADER = "x-acalys-client-ip";
export const CLIENT_IP_TIMESTAMP_HEADER = "x-acalys-client-ip-timestamp";
export const CLIENT_IP_SIGNATURE_HEADER = "x-acalys-client-ip-signature";
const SIGNATURE_VERSION = "acalys-client-ip-v1";
const MAX_CLOCK_SKEW_MS = 60_000;

function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function clientIpSignature(secret: string, ip: string, timestamp: string, requestId: string): string {
  return createHmac("sha256", secret)
    .update(SIGNATURE_VERSION, "utf8")
    .update("\0", "utf8")
    .update(timestamp, "utf8")
    .update("\0", "utf8")
    .update(requestId, "utf8")
    .update("\0", "utf8")
    .update(ip, "utf8")
    .digest("base64url");
}

export function verifyTrustedClientIp(
  fallbackIp: string,
  headers: Record<string, string | string[] | undefined>,
  requestId: string,
  secret: string,
  nowMs = Date.now(),
): string {
  if (!secret) return fallbackIp;

  const ip = singleHeader(headers[CLIENT_IP_HEADER]);
  const timestamp = singleHeader(headers[CLIENT_IP_TIMESTAMP_HEADER]);
  const signature = singleHeader(headers[CLIENT_IP_SIGNATURE_HEADER]);
  if (!ip || !timestamp || !signature || isIP(ip) === 0) return fallbackIp;

  // Decimal milliseconds are deliberately strict: accepting alternate number syntax makes
  // canonical signing ambiguous across runtimes and weakens replay-window validation.
  if (!/^\d{13}$/.test(timestamp)) return fallbackIp;
  const signedAt = Number(timestamp);
  if (!Number.isSafeInteger(signedAt) || Math.abs(nowMs - signedAt) > MAX_CLOCK_SKEW_MS) return fallbackIp;

  const expected = clientIpSignature(secret, ip, timestamp, requestId);
  const left = Buffer.from(signature, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length || !timingSafeEqual(left, right)) return fallbackIp;
  return ip;
}

/**
 * Resolve the address used for security throttles and privacy-preserving session metadata.
 *
 * Browser traffic normally arrives through the Acalys Next.js gateway. The gateway signs a
 * client address that came from a deployment-controlled ingress header. Direct/public API
 * traffic has no valid signature and safely falls back to Fastify's socket/trustProxy address.
 * This prevents arbitrary clients from escaping rate limits by spoofing X-Forwarded-For.
 */
export function securityClientIp(request: FastifyRequest): string {
  return verifyTrustedClientIp(
    request.ip,
    request.headers as Record<string, string | string[] | undefined>,
    request.id,
    env().DASHBOARD_GATEWAY_SHARED_SECRET,
  );
}
