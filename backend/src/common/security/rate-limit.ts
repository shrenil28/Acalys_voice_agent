import { normalizeIP } from "@fastify/rate-limit";

export const EDGE_RATE_LIMIT_DEFAULT_MAX = 300;
/**
 * Carrier webhooks (`/carrier/<provider>/...`) per provider per network source. A carrier sends
 * every customer's calls and texts from a small set of shared addresses, so the 300/minute bucket
 * a person's browser gets would throttle a whole deployment's traffic behind one Twilio egress IP;
 * a refused status report or inbound text is then lost or retried by the carrier on its own terms.
 */
export const CARRIER_WEBHOOK_RATE_LIMIT_DEFAULT_MAX = 6_000;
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

const CARRIER_PATH = /^\/carrier\/([a-z][a-z0-9-]{1,31})(?:\/|$|\?)/;

/**
 * The carrier a request is a webhook from, by its path alone, or null. Only the route's provider
 * segment is read: the bucket a request lands in never depends on a header or body it controls.
 */
export function carrierWebhookProvider(url: string): string | null {
  return CARRIER_PATH.exec(url)?.[1] ?? null;
}

/**
 * The edge bucket a request counts against. Carrier webhooks keep a per-network-source bucket --
 * abuse from one address is still capped -- but in their own namespace per provider, so a burst
 * of one carrier's callbacks never spends the dashboard's budget and the reverse. Forging the
 * path buys nothing: an unsigned request to `/carrier/*` is refused by signature verification,
 * and the carrier bucket per address is bounded too.
 */
export function edgeRateLimitKey(url: string, ip: string): string {
  const provider = carrierWebhookProvider(url);
  return provider ? `carrier:${provider}:${edgeRateLimitIdentity(ip)}` : edgeRateLimitIdentity(ip);
}

/** The cap for that bucket. */
export function edgeRateLimitMax(url: string, limits: { edge: number; carrier: number }): number {
  return carrierWebhookProvider(url) ? limits.carrier : limits.edge;
}

/**
 * The edge limiter's @fastify/rate-limit options, in one place so tests run what production runs.
 * Fails closed when Redis is unavailable (`skipOnError: false`).
 */
export function edgeRateLimitOptions(input: {
  redis: unknown;
  limits: { edge: number; carrier: number };
  clientIp: (request: any) => string;
}) {
  return {
    global: true,
    redis: input.redis,
    skipOnError: false,
    // Carrier webhooks get their own, larger per-provider bucket (edgeRateLimitKey).
    max: async (request: { url: string }) => edgeRateLimitMax(request.url, input.limits),
    // Keep this numeric so the Redis PX TTL is an explicit invariant rather than depending on
    // a human-duration parser. The versioned namespace also prevents stale keys from a previous
    // limiter contract from contaminating a new deployment.
    timeWindow: EDGE_RATE_LIMIT_WINDOW_MS,
    nameSpace: EDGE_RATE_LIMIT_NAMESPACE,
    keyGenerator: (request: any) => edgeRateLimitKey(request.url, input.clientIp(request)),
    errorResponseBuilder: (_request: unknown, context: { ttl: unknown }) => edgeRateLimitResponse(context.ttl),
  };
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
