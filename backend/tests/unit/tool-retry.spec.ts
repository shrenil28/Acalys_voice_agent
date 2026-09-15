import { describe, expect, it } from "vitest";
import {
  MIN_RETRY_ATTEMPT_MS,
  isRetryableFailure,
  nextRetry,
  retryDelayMs,
  type ToolRetryPolicy,
} from "../../src/modules/runtime/tool-retry.js";

/*
 * Function Tool retries (owner decisions, 15 September 2026): only failures that provably did not
 * act are retried, backoff has a ceiling, and retries never extend how long anyone waits.
 */

const policy: ToolRetryPolicy = {
  strategy: "exponential", maxRetries: 3, baseDelaySeconds: 1, maxDelaySeconds: 3, nonRetryableStatusCodes: [503],
};

describe("which failures may be retried", () => {
  it("retries a request that never reached the server", () => {
    expect(isRetryableFailure(policy, { kind: "not_sent" })).toBe(true);
  });

  it("retries 429 and 5xx, unless the status is listed as non-retryable", () => {
    for (const statusCode of [429, 500, 502, 504, 599]) {
      expect(isRetryableFailure(policy, { kind: "status", statusCode }), String(statusCode)).toBe(true);
    }
    expect(isRetryableFailure(policy, { kind: "status", statusCode: 503 })).toBe(false);
  });

  it("never retries a request that may have acted, or any other client error", () => {
    expect(isRetryableFailure(policy, { kind: "unknown" })).toBe(false);
    for (const statusCode of [400, 401, 403, 404, 409, 422]) {
      expect(isRetryableFailure(policy, { kind: "status", statusCode }), String(statusCode)).toBe(false);
    }
  });
});

describe("how long to wait before a retry", () => {
  it("doubles an exponential delay up to the ceiling", () => {
    expect([1, 2, 3, 4].map((retry) => retryDelayMs(policy, retry))).toEqual([1_000, 2_000, 3_000, 3_000]);
  });

  it("keeps a fixed delay constant, still under the ceiling", () => {
    const fixed: ToolRetryPolicy = { ...policy, strategy: "fixed", baseDelaySeconds: 5, maxDelaySeconds: 2 };
    expect([1, 2, 3].map((retry) => retryDelayMs(fixed, retry))).toEqual([2_000, 2_000, 2_000]);
  });
});

describe("deciding the next retry", () => {
  it("retries within the policy's count and the remaining budget", () => {
    expect(nextRetry({ policy, retriesSoFar: 0, failure: { kind: "status", statusCode: 502 }, remainingMs: 30_000 }))
      .toEqual({ retry: true, delayMs: 1_000 });
    expect(nextRetry({ policy, retriesSoFar: 2, failure: { kind: "not_sent" }, remainingMs: 30_000 }))
      .toEqual({ retry: true, delayMs: 3_000 });
  });

  it("stops at the policy's retry count", () => {
    expect(nextRetry({ policy, retriesSoFar: 3, failure: { kind: "not_sent" }, remainingMs: 30_000 })).toEqual({ retry: false });
  });

  it("does not start a retry that could not finish in the time left", () => {
    // A 2 s delay plus the minimum attempt does not fit in 2.5 s.
    expect(nextRetry({ policy, retriesSoFar: 1, failure: { kind: "not_sent" }, remainingMs: 2_000 + MIN_RETRY_ATTEMPT_MS - 1 }))
      .toEqual({ retry: false });
    expect(nextRetry({ policy, retriesSoFar: 1, failure: { kind: "not_sent" }, remainingMs: 2_000 + MIN_RETRY_ATTEMPT_MS }))
      .toEqual({ retry: true, delayMs: 2_000 });
  });

  it("never retries without a policy, or a failure that may have acted", () => {
    expect(nextRetry({ policy: undefined, retriesSoFar: 0, failure: { kind: "not_sent" }, remainingMs: 60_000 })).toEqual({ retry: false });
    expect(nextRetry({ policy: null, retriesSoFar: 0, failure: { kind: "status", statusCode: 500 }, remainingMs: 60_000 })).toEqual({ retry: false });
    expect(nextRetry({ policy, retriesSoFar: 0, failure: { kind: "unknown" }, remainingMs: 60_000 })).toEqual({ retry: false });
  });
});
