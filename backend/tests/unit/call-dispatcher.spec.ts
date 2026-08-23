import { describe, expect, it } from "vitest";
import {
  computeRetryDelayMs,
  sanitizeDispatchFailureCode,
  sanitizeDispatchFailureMessage,
} from "../../src/modules/calls/call-dispatcher.service.js";

describe("Call dispatcher pure safety helpers", () => {
  it("uses bounded exponential backoff with bounded jitter", () => {
    expect(computeRetryDelayMs(1, { random: () => 0.5 })).toBe(1000);
    expect(computeRetryDelayMs(2, { random: () => 0.5 })).toBe(2000);
    expect(computeRetryDelayMs(20, { random: () => 0.5 })).toBe(60000);
    expect(computeRetryDelayMs(3, { baseMs: 1000, maxMs: 10000, jitterRatio: 0.2, random: () => 0 })).toBe(3200);
    expect(computeRetryDelayMs(3, { baseMs: 1000, maxMs: 10000, jitterRatio: 0.2, random: () => 1 })).toBe(4800);
    expect(computeRetryDelayMs(20, { maxMs: 60000, jitterRatio: 0.2, random: () => 1 })).toBe(60000);
  });

  it("sanitizes credential-bearing worker/provider errors before persistence", () => {
    const sanitized = sanitizeDispatchFailureMessage(
      "Authorization: Bearer abc.secret token=my-token url=https://user:pass@example.com/cb?api_key=sekret\nnext",
    );
    expect(sanitized).not.toContain("abc.secret");
    expect(sanitized).not.toContain("my-token");
    expect(sanitized).not.toContain("user:pass");
    expect(sanitized).not.toContain("sekret");
    expect(sanitized).not.toContain("\n");
    expect(sanitized).toContain("[REDACTED]");
  });

  it("normalizes and bounds persisted failure codes", () => {
    expect(sanitizeDispatchFailureCode(" provider timeout / 503 ")).toBe("provider_timeout_503");
    expect(sanitizeDispatchFailureCode("")).toBe("dispatch_failure");
    expect(sanitizeDispatchFailureCode("x".repeat(300))).toHaveLength(128);
  });
});
