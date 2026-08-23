import { describe, expect, it } from "vitest";
import { loginAttemptKey } from "../../src/modules/auth/login-attempt-limiter.service.js";

describe("loginAttemptKey", () => {
  it("pseudonymizes normalized account identifiers with an independent keyed HMAC", () => {
    const email = "victim@example.com";
    const first = loginAttemptKey(email, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const second = loginAttemptKey(email, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");

    expect(first).toMatch(/^auth:login-attempt:v2:[A-Za-z0-9_-]{43}$/);
    expect(first).not.toContain(email);
    expect(second).not.toBe(first);
  });

  it("is stable for the same normalized identity and secret", () => {
    const secret = "cccccccccccccccccccccccccccccccc";
    expect(loginAttemptKey("person@example.com", secret)).toBe(loginAttemptKey("person@example.com", secret));
  });
});
