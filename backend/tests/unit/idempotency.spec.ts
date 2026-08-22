import { describe, expect, it } from "vitest";
import { requestHash, validateIdempotencyKey } from "../../src/modules/idempotency/idempotency.js";

describe("idempotency request identity", () => {
  it("hashes semantically identical object-key order identically", () => {
    expect(requestHash({ b: 2, a: { z: 1, y: [3, { q: true, p: false }] } }))
      .toBe(requestHash({ a: { y: [3, { p: false, q: true }], z: 1 }, b: 2 }));
  });

  it("does not collapse array order", () => {
    expect(requestHash({ ids: ["a", "b"] })).not.toBe(requestHash({ ids: ["b", "a"] }));
  });

  it("rejects empty, control-character and oversized keys", () => {
    expect(() => validateIdempotencyKey("   ")).toThrow();
    expect(() => validateIdempotencyKey("abc\nxyz")).toThrow();
    expect(() => validateIdempotencyKey("x".repeat(256))).toThrow();
  });

  it("accepts a visible ASCII client key", () => {
    expect(validateIdempotencyKey(" assistant:create:01ABC ")).toBe("assistant:create:01ABC");
  });
});
