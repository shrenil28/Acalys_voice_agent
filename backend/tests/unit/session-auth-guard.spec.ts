import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/common/errors/api-error.js";
import { shouldClearSessionCookieOnAuthError } from "../../src/modules/auth/session-auth.guard.js";

describe("session auth cookie invalidation", () => {
  it("clears only after an authoritative authentication failure", () => {
    expect(shouldClearSessionCookieOnAuthError(new ApiError(401, "UNAUTHENTICATED", "expired"))).toBe(true);
    expect(shouldClearSessionCookieOnAuthError(new ApiError(503, "DATABASE_UNAVAILABLE", "temporary", {}, true))).toBe(false);
    expect(shouldClearSessionCookieOnAuthError(new Error("connection reset"))).toBe(false);
  });
});
