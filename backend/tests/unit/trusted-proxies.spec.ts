import { describe, expect, it } from "vitest";
import { parseTrustedProxies, trustProxyOption } from "../../src/common/security/trusted-proxies.js";

describe("trusted proxies", () => {
  it("trusts nothing when unset, so forwarded headers are ignored", () => {
    expect(trustProxyOption("")).toBe(false);
    expect(trustProxyOption("  ,  ")).toBe(false);
  });

  it("accepts addresses, CIDR ranges and named ranges", () => {
    expect(parseTrustedProxies("10.0.0.5, 10.1.0.0/16, fd00::/8, ::1, loopback")).toEqual([
      "10.0.0.5", "10.1.0.0/16", "fd00::/8", "::1", "loopback",
    ]);
  });

  it("refuses a hop count, which is what fastify disabled for being spoofable", () => {
    expect(() => parseTrustedProxies("1")).toThrow(/not an IP address/);
  });

  it("refuses a /0 range, which trusts every client", () => {
    expect(() => parseTrustedProxies("0.0.0.0/0")).toThrow(/trusts every address/);
    expect(() => parseTrustedProxies("::/0")).toThrow(/trusts every address/);
  });

  it("refuses malformed prefixes and hostnames", () => {
    expect(() => parseTrustedProxies("10.0.0.0/33")).toThrow(/invalid prefix/);
    expect(() => parseTrustedProxies("10.0.0.0/8/1")).toThrow(/not an IP address/);
    expect(() => parseTrustedProxies("proxy.internal")).toThrow(/not an IP address/);
  });
});
