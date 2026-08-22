import { describe, expect, it } from "vitest";
import { hashIp, sha256 } from "../../src/common/security/hashing.js";

describe("security hashing", () => {
  it("uses a stable keyed fingerprint for session IP metadata", () => {
    const first = hashIp("203.0.113.42");
    const again = hashIp("203.0.113.42");
    const other = hashIp("203.0.113.43");

    expect(first).toBe(again);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(other).not.toBe(first);
  });

  it("does not store the legacy unkeyed IP digest", () => {
    expect(hashIp("203.0.113.42")).not.toBe(sha256("ip:203.0.113.42"));
  });

  it("preserves absence rather than manufacturing a fingerprint", () => {
    expect(hashIp(undefined)).toBeNull();
  });
});
