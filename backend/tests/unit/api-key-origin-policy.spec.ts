import { describe, expect, it } from "vitest";
import { normalizeAllowedOrigin, normalizeAllowedOrigins } from "../../src/modules/api-keys/api-key-origin-policy.js";

describe("API-key browser origin policy", () => {
  it("canonicalizes browser origins and default ports", () => {
    expect(normalizeAllowedOrigin(" https://Example.COM:443 ")).toBe("https://example.com");
    expect(normalizeAllowedOrigin("http://Example.COM:80")).toBe("http://example.com");
    expect(normalizeAllowedOrigin("https://example.com:8443")).toBe("https://example.com:8443");
    expect(normalizeAllowedOrigin("*")).toBe("*");
  });

  it.each([
    "ftp://example.com",
    "https://user:password@example.com",
    "https://example.com/path",
    "https://example.com/?query=secret",
    "https://example.com/#fragment",
    "not an origin",
    "",
  ])("rejects values that are not browser Origin principals: %s", (value) => {
    expect(normalizeAllowedOrigin(value)).toBeNull();
  });

  it("deduplicates canonical equivalents and rejects any malformed member", () => {
    expect(normalizeAllowedOrigins(["https://EXAMPLE.com:443", "https://example.com", "https://example.com:8443"]))
      .toEqual(["https://example.com", "https://example.com:8443"]);
    expect(() => normalizeAllowedOrigins(["https://example.com", "https://example.com/path"]))
      .toThrow(/invalid browser origin/i);
  });
});
