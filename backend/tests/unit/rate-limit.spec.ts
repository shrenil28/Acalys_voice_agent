import { describe, expect, it } from "vitest";
import {
  CARRIER_WEBHOOK_RATE_LIMIT_DEFAULT_MAX,
  EDGE_RATE_LIMIT_DEFAULT_MAX,
  EDGE_RATE_LIMIT_NAMESPACE,
  EDGE_RATE_LIMIT_WINDOW_MS,
  asEdgeRateLimitFailure,
  carrierWebhookProvider,
  edgeRateLimitIdentity,
  edgeRateLimitKey,
  edgeRateLimitMax,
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

describe("carrier webhook edge buckets (SMS foundation phase 1)", () => {
  const limits = { edge: 300, carrier: 6_000 };

  it("reads the carrier from the route path only", () => {
    expect(carrierWebhookProvider("/carrier/twilio/sms/pn_1")).toBe("twilio");
    expect(carrierWebhookProvider("/carrier/twilio/sms-status/pn_1/smsm_1?x=1")).toBe("twilio");
    expect(carrierWebhookProvider("/carrier/vonage/events/app_1/answer")).toBe("vonage");
    expect(carrierWebhookProvider("/carrier/telnyx")).toBe("telnyx");
    for (const url of ["/dashboard/v1/messages", "/carriers/twilio/sms", "/x/carrier/twilio/sms", "/carrier/Twilio/sms", "/carrier/", "/carrier/t"]) {
      expect(carrierWebhookProvider(url)).toBeNull();
    }
  });

  it("gives each carrier its own bucket per network source, apart from the dashboard's", () => {
    const ip = "203.0.113.10";
    const twilio = edgeRateLimitKey("/carrier/twilio/sms/pn_1", ip);
    expect(twilio).toBe(edgeRateLimitKey("/carrier/twilio/status/pn_2", ip));
    expect(twilio).not.toBe(edgeRateLimitKey("/carrier/vonage/events/app/answer", ip));
    expect(twilio).not.toBe(edgeRateLimitKey("/dashboard/v1/messages", ip));
    // Still per address: one abusive source cannot spend another's carrier budget.
    expect(twilio).not.toBe(edgeRateLimitKey("/carrier/twilio/sms/pn_1", "203.0.113.11"));
    expect(edgeRateLimitKey("/dashboard/v1/messages", ip)).toBe(edgeRateLimitIdentity(ip));
  });

  it("caps carrier buckets at the carrier limit and everything else at the edge limit", () => {
    expect(edgeRateLimitMax("/carrier/twilio/sms/pn_1", limits)).toBe(6_000);
    expect(edgeRateLimitMax("/dashboard/v1/messages", limits)).toBe(300);
    expect(CARRIER_WEBHOOK_RATE_LIMIT_DEFAULT_MAX).toBe(6_000);
  });
});
