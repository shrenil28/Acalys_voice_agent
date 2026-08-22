import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/common/errors/api-error.js";
import { shouldClearSessionCookieOnAuthError } from "../../src/modules/auth/session-auth.guard.js";

describe("session auth cookie invalidation", () => {
  it("never clears a cookie from a generic guard failure because stale responses can race rotation", () => {
    expect(shouldClearSessionCookieOnAuthError(new ApiError(401, "UNAUTHENTICATED", "expired"))).toBe(false);
    expect(shouldClearSessionCookieOnAuthError(new ApiError(401, "UNAUTHENTICATED", "revoked"))).toBe(false);
    expect(shouldClearSessionCookieOnAuthError(new ApiError(503, "DATABASE_UNAVAILABLE", "temporary", {}, true))).toBe(false);
    expect(shouldClearSessionCookieOnAuthError(new Error("connection reset"))).toBe(false);
  });
});
