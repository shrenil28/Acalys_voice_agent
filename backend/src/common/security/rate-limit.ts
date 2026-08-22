import { normalizeIP } from "@fastify/rate-limit";

export const EDGE_RATE_LIMIT_DEFAULT_MAX = 300;
export const EDGE_RATE_LIMIT_WINDOW_MS = 60_000;
export const EDGE_RATE_LIMIT_NAMESPACE = "acalys:edge-rate-limit:v1:";

export type EdgeRateLimitFailure = {
  statusCode: 429;
  code: "RATE_LIMITED";
  message: "Too many requests.";
  retryable: true;
  details: { retryAfterSeconds: number };
};

/**
 * Security throttles must not trust attacker-controlled Authorization/Cookie values when
 * choosing a bucket. An unauthenticated caller can vary those values on every request and
 * otherwise manufacture an unlimited number of rate-limit identities.
 *
 * Principal/org quotas are enforced separately after authentication. The shared edge limit
 * therefore uses the normalized network source only.
 */
export function edgeRateLimitIdentity(ip: string): string {
  return `ip:${normalizeIP(ip, 64)}`;
}

/**
 * Keep the plugin-facing error object intentionally flat. @fastify/rate-limit copies these
 * enumerable properties onto its RateLimitError before throwing it. The Nest exception filter
 * then recognizes this exact shape and serializes the normal Acalys API envelope.
 */
export function edgeRateLimitResponse(ttlMs: unknown): EdgeRateLimitFailure {
  const finiteTtlMs = typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs >= 0
    ? ttlMs
    : EDGE_RATE_LIMIT_WINDOW_MS;
  return {
    statusCode: 429,
    code: "RATE_LIMITED",
    message: "Too many requests.",
    retryable: true,
    details: { retryAfterSeconds: Math.max(1, Math.ceil(finiteTtlMs / 1_000)) },
  };
}

/**
 * Only recognize the exact error contract emitted by our rate-limit builder. This avoids
 * accidentally converting arbitrary thrown objects carrying statusCode=429 into trusted API
 * errors while still preserving Fastify's distributed Redis limiter through Nest's catch-all
 * exception boundary.
 */
export function asEdgeRateLimitFailure(error: unknown): EdgeRateLimitFailure | null {
  if (typeof error !== "object" || error === null) return null;
  const candidate = error as Record<string, unknown>;
  if (
    candidate.statusCode !== 429
    || candidate.code !== "RATE_LIMITED"
    || candidate.message !== "Too many requests."
    || candidate.retryable !== true
  ) return null;

  if (typeof candidate.details !== "object" || candidate.details === null) return null;
  const retryAfterSeconds = (candidate.details as Record<string, unknown>).retryAfterSeconds;
  if (typeof retryAfterSeconds !== "number" || !Number.isFinite(retryAfterSeconds) || retryAfterSeconds < 1) return null;

  return {
    statusCode: 429,
    code: "RATE_LIMITED",
    message: "Too many requests.",
    retryable: true,
    details: { retryAfterSeconds: Math.ceil(retryAfterSeconds) },
  };
}
