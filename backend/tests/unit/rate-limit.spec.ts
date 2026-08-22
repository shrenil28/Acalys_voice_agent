import { describe, expect, it } from "vitest";
import {
  EDGE_RATE_LIMIT_DEFAULT_MAX,
  EDGE_RATE_LIMIT_NAMESPACE,
  EDGE_RATE_LIMIT_WINDOW_MS,
  asEdgeRateLimitFailure,
  edgeRateLimitIdentity,
  edgeRateLimitResponse,
} from "../../src/common/security/rate-limit.js";

describe("edge rate-limit identity", () => {
  it("is tied to the network source rather than attacker-controlled credentials", () => {
    expect(edgeRateLimitIdentity("203.0.113.10")).toBe(edgeRateLimitIdentity("203.0.113.10"));
    expect(edgeRateLimitIdentity("203.0.113.10")).not.toBe(edgeRateLimitIdentity("203.0.113.11"));
  });

  it("collapses IPv6 addresses to a /64 edge bucket", () => {
    expect(edgeRateLimitIdentity("2001:db8:abcd:12::1")).toBe(edgeRateLimitIdentity("2001:db8:abcd:12::99"));
    expect(edgeRateLimitIdentity("2001:db8:abcd:12::1")).not.toBe(edgeRateLimitIdentity("2001:db8:abcd:13::1"));
  });
});

describe("edge rate-limit contract", () => {
  it("pins the production default to 300 requests per explicit one-minute Redis window", () => {
    expect(EDGE_RATE_LIMIT_DEFAULT_MAX).toBe(300);
    expect(EDGE_RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(EDGE_RATE_LIMIT_NAMESPACE).toBe("acalys:edge-rate-limit:v1:");
  });

  it("converts the plugin TTL from milliseconds to a conservative Retry-After value", () => {
    expect(edgeRateLimitResponse(39_001)).toEqual({
      statusCode: 429,
      code: "RATE_LIMITED",
      message: "Too many requests.",
      retryable: true,
      details: { retryAfterSeconds: 40 },
    });
    expect(edgeRateLimitResponse(Number.NaN).details.retryAfterSeconds).toBe(60);
  });

  it("recognizes only the exact trusted rate-limit failure shape", () => {
    const valid = Object.assign(new Error("Too many requests."), edgeRateLimitResponse(10_001));
    expect(asEdgeRateLimitFailure(valid)).toEqual({
      statusCode: 429,
      code: "RATE_LIMITED",
      message: "Too many requests.",
      retryable: true,
      details: { retryAfterSeconds: 11 },
    });

    expect(asEdgeRateLimitFailure({ statusCode: 429, code: "RATE_LIMITED" })).toBeNull();
    expect(asEdgeRateLimitFailure({
      statusCode: 429,
      code: "OTHER",
      message: "Too many requests.",
      retryable: true,
      details: { retryAfterSeconds: 1 },
    })).toBeNull();
    expect(asEdgeRateLimitFailure({
      statusCode: 429,
      code: "RATE_LIMITED",
      message: "Too many requests.",
      retryable: true,
      details: { retryAfterSeconds: Number.NaN },
    })).toBeNull();
  });
});
