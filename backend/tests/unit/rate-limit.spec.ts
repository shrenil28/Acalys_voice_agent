import { describe, expect, it } from "vitest";
import { edgeRateLimitIdentity } from "../../src/common/security/rate-limit.js";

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
