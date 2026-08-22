import { describe, expect, it } from "vitest";
import {
  CLIENT_IP_HEADER,
  CLIENT_IP_SIGNATURE_HEADER,
  CLIENT_IP_TIMESTAMP_HEADER,
  clientIpSignature,
  verifyTrustedClientIp,
} from "../../src/common/security/trusted-client-ip.js";

const SECRET = "0123456789abcdef0123456789abcdef";
const REQUEST_ID = "req_test_123";
const NOW = 1_775_900_000_000;

function signed(ip: string, timestamp = String(NOW), requestId = REQUEST_ID) {
  return {
    [CLIENT_IP_HEADER]: ip,
    [CLIENT_IP_TIMESTAMP_HEADER]: timestamp,
    [CLIENT_IP_SIGNATURE_HEADER]: clientIpSignature(SECRET, ip, timestamp, requestId),
  };
}

describe("trusted dashboard client IP envelope", () => {
  it("accepts a valid signed IPv4 address", () => {
    expect(verifyTrustedClientIp("10.0.0.8", signed("203.0.113.7"), REQUEST_ID, SECRET, NOW)).toBe("203.0.113.7");
  });

  it("accepts a valid signed IPv6 address", () => {
    expect(verifyTrustedClientIp("10.0.0.8", signed("2001:db8::123"), REQUEST_ID, SECRET, NOW)).toBe("2001:db8::123");
  });

  it("falls back when the signature is forged or rebound to another request id", () => {
    const headers = signed("203.0.113.7");
    expect(verifyTrustedClientIp("10.0.0.8", { ...headers, [CLIENT_IP_SIGNATURE_HEADER]: "forged" }, REQUEST_ID, SECRET, NOW)).toBe("10.0.0.8");
    expect(verifyTrustedClientIp("10.0.0.8", headers, "req_other", SECRET, NOW)).toBe("10.0.0.8");
  });

  it("falls back for stale, future, malformed, or non-IP envelopes", () => {
    expect(verifyTrustedClientIp("10.0.0.8", signed("203.0.113.7", String(NOW - 60_001)), REQUEST_ID, SECRET, NOW)).toBe("10.0.0.8");
    expect(verifyTrustedClientIp("10.0.0.8", signed("203.0.113.7", String(NOW + 60_001)), REQUEST_ID, SECRET, NOW)).toBe("10.0.0.8");
    expect(verifyTrustedClientIp("10.0.0.8", signed("203.0.113.7", "1e12"), REQUEST_ID, SECRET, NOW)).toBe("10.0.0.8");
    expect(verifyTrustedClientIp("10.0.0.8", signed("not-an-ip"), REQUEST_ID, SECRET, NOW)).toBe("10.0.0.8");
  });

  it("never trusts unsigned forwarded metadata when the shared secret is configured", () => {
    expect(verifyTrustedClientIp(
      "10.0.0.8",
      { [CLIENT_IP_HEADER]: "203.0.113.7" },
      REQUEST_ID,
      SECRET,
      NOW,
    )).toBe("10.0.0.8");
  });
});
