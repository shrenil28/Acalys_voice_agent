import { describe, expect, it } from "vitest";
import { assertDevelopmentEmailVerificationEnabled } from "../../src/modules/auth/email-verification.service.js";
import { refusalForUnverifiedEmail } from "../../src/modules/auth/session-auth.guard.js";

/**
 * Production readiness R3, slice 2 (owner decision, 16 September 2026): an unverified account signs in, reads,
 * and acts on nothing.
 *
 * The decision is a pure function so the rule can be stated as a table rather than inferred from HTTP
 * behaviour. What matters is both directions: everything that changes state is refused, and the few actions
 * that must remain possible before verification are not -- otherwise someone signs in with no way forward.
 */

const unverified = { authType: "session", emailVerified: false };
const verified = { authType: "session", emailVerified: true };
const apiKey = { authType: "apiKey" };

describe("what an unverified account may not do", () => {
  it.each([
    ["POST", "/dashboard/v1/assistants"],
    ["PATCH", "/dashboard/v1/assistants/asst_1"],
    ["DELETE", "/dashboard/v1/tools/tool_1"],
    ["PUT", "/dashboard/v1/squads/squad_1"],
    // Creating an organization is new tenant state, so it waits for the address to be confirmed.
    ["POST", "/dashboard/v1/auth/create-organization"],
  ])("refuses %s %s with a code the dashboard can act on", (method, path) => {
    const refusal = refusalForUnverifiedEmail(unverified, method, path);
    expect(refusal, `${method} ${path} must be refused`).not.toBeNull();
    expect(refusal!.statusCode).toBe(403);
    expect(refusal!.code).toBe("EMAIL_NOT_VERIFIED");
  });

  it("refuses a path that only looks like an allowed one", () => {
    // Prefix matching without a boundary would open every route starting with these characters.
    expect(refusalForUnverifiedEmail(unverified, "POST", "/dashboard/v1/auth/verify-email-other")).not.toBeNull();
    expect(refusalForUnverifiedEmail(unverified, "POST", "/dashboard/v1/auth/sessions-export")).not.toBeNull();
  });

  it("does not depend on how the method is spelled", () => {
    expect(refusalForUnverifiedEmail(unverified, "post", "/dashboard/v1/assistants")).not.toBeNull();
  });
});

describe("what an unverified account may still do", () => {
  it.each([
    ["GET", "/dashboard/v1/assistants"],
    ["HEAD", "/dashboard/v1/assistants"],
    ["GET", "/dashboard/v1/auth/session"],
  ])("allows reading: %s %s", (method, path) => {
    expect(refusalForUnverifiedEmail(unverified, method, path)).toBeNull();
  });

  it.each([
    ["POST", "/dashboard/v1/auth/logout"],
    ["POST", "/dashboard/v1/auth/logout-all"],
    ["POST", "/dashboard/v1/auth/verify-email"],
    ["POST", "/dashboard/v1/auth/verify-email/resend"],
    ["DELETE", "/dashboard/v1/auth/sessions/sess_01h0000000000000000000000"],
  ])("allows getting out and proving the address: %s %s", (method, path) => {
    expect(refusalForUnverifiedEmail(unverified, method, path)).toBeNull();
  });
});

describe("the local email-verification shortcut", () => {
  it("exists only in development", () => {
    expect(() => assertDevelopmentEmailVerificationEnabled("development")).not.toThrow();
    for (const nodeEnv of ["test", "production"]) {
      expect(() => assertDevelopmentEmailVerificationEnabled(nodeEnv)).toThrowError(expect.objectContaining({
        statusCode: 404,
        code: "NOT_FOUND",
      }));
    }
  });
});

describe("who the gate does not apply to", () => {
  it("leaves a verified account alone", () => {
    expect(refusalForUnverifiedEmail(verified, "POST", "/dashboard/v1/assistants")).toBeNull();
  });

  it("leaves API keys alone, because a machine caller has no mailbox to prove", () => {
    // A key is issued from inside an organization by someone who already got in.
    expect(refusalForUnverifiedEmail(apiKey, "POST", "/dashboard/v1/assistants")).toBeNull();
  });
});
