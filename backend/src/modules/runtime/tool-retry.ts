/**
 * Retry policy for Function Tool requests (owner decisions, 15 September 2026).
 *
 * One retry vocabulary: the Runtime Server `retryPolicy` shape. Only failures that provably did not
 * act are retried -- a request that never reached the server, and a 429 or 5xx response whose status
 * is not listed as non-retryable. A timeout or a connection dropped after the request was sent is
 * never retried, because the server may already have acted; neither is any other 4xx.
 *
 * Pure: the decision and the delay. The synchronous path and the async executor each own their loop
 * and their budget.
 */

export type ToolRetryPolicy = {
  readonly strategy: "fixed" | "exponential";
  readonly maxRetries: number;
  readonly baseDelaySeconds: number;
  readonly maxDelaySeconds: number;
  readonly nonRetryableStatusCodes: readonly number[];
};

/**
 * What one attempt's failure proves.
 *
 * `not_sent`: the request never reached the server (DNS, connect or TLS failure).
 * `status`: the server answered with this status.
 * `unknown`: the request may have reached the server -- a timeout or dropped connection after sending.
 */
export type AttemptFailure =
  | { readonly kind: "not_sent" }
  | { readonly kind: "status"; readonly statusCode: number }
  | { readonly kind: "unknown" };

/** A retry is started only if at least this much of the budget would remain for the attempt itself. */
export const MIN_RETRY_ATTEMPT_MS = 1_000;

export function isRetryableFailure(policy: ToolRetryPolicy, failure: AttemptFailure): boolean {
  if (failure.kind === "not_sent") return true;
  if (failure.kind === "unknown") return false;
  if (policy.nonRetryableStatusCodes.includes(failure.statusCode)) return false;
  return failure.statusCode === 429 || (failure.statusCode >= 500 && failure.statusCode <= 599);
}

/** The delay before the `retryNumber`-th retry (1-based), never beyond the policy's ceiling. */
export function retryDelayMs(policy: ToolRetryPolicy, retryNumber: number): number {
  const base = policy.baseDelaySeconds * 1_000;
  const raw = policy.strategy === "exponential" ? base * 2 ** Math.max(0, retryNumber - 1) : base;
  return Math.min(raw, policy.maxDelaySeconds * 1_000);
}

/**
 * Whether to retry after a failed attempt, and after how long.
 *
 * `remainingMs` is what is left of the whole budget -- the Tool's own timeout for a synchronous call,
 * the execution deadline for an async one. A retry whose delay would not leave time to make the
 * request is not started: retries never extend how long anyone waits.
 */
export function nextRetry(input: {
  policy: ToolRetryPolicy | null | undefined;
  retriesSoFar: number;
  failure: AttemptFailure;
  remainingMs: number;
}): { retry: true; delayMs: number } | { retry: false } {
  const { policy } = input;
  if (!policy || input.retriesSoFar >= policy.maxRetries || !isRetryableFailure(policy, input.failure)) {
    return { retry: false };
  }
  const delayMs = retryDelayMs(policy, input.retriesSoFar + 1);
  if (delayMs + MIN_RETRY_ATTEMPT_MS > input.remainingMs) return { retry: false };
  return { retry: true, delayMs };
}
