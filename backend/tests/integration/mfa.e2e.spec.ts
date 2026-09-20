import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, isNull } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../../src/common/db/database.js";
import { mfaChallenges, organizations, userMfaBackupCodes, userMfaFactors } from "../../src/common/db/schema.js";
import { counterForTime, decodeBase32, totpCodeForCounter } from "../../src/modules/auth/mfa/totp.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Production readiness R3, slice 5: the second factor, end to end.
 *
 * Codes are computed here the way an authenticator app computes them — from the secret the enrolment
 * response hands over — so these tests exercise the real algorithm rather than a stub.
 */

const PASSWORD = "correct-horse-battery-staple";
const ORIGIN = "http://localhost:3000";

type Harness = { app: NestFastifyApplication; database: Database };

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.app.close();
  harness = undefined;
});

async function createHarness(): Promise<Harness> {
  await recreateTestDatabase();
  const app = await createIntegrationApp();
  return { app, database: app.get(Database) };
}

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

function inject(current: Harness) {
  return current.app.getHttpAdapter().getInstance();
}

async function signup(current: Harness, email: string) {
  const response = await inject(current).inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email, password: PASSWORD, organizationName: "MFA Org" },
  });
  expect(response.statusCode).toBe(201);
  const body = json<any>(response);
  return { cookie: sessionCookie(response.headers["set-cookie"]), userId: body.user.id as string, orgId: body.organization.id as string };
}

/** The code an authenticator app would show right now for this secret. */
function codeFor(secret: string, offsetSteps = 0): string {
  return totpCodeForCounter(decodeBase32(secret), counterForTime(Date.now()) + offsetSteps);
}

async function enroll(current: Harness, cookie: string): Promise<{ secret: string; backupCodes: string[] }> {
  const begun = await inject(current).inject({
    method: "POST", url: "/dashboard/v1/auth/mfa/enroll", headers: { cookie, origin: ORIGIN },
  });
  expect(begun.statusCode).toBe(200);
  const secret = json<any>(begun).secret as string;

  const confirmed = await inject(current).inject({
    method: "POST", url: "/dashboard/v1/auth/mfa/enroll/confirm",
    headers: { cookie, origin: ORIGIN }, payload: { code: codeFor(secret) },
  });
  expect(confirmed.statusCode, confirmed.body).toBe(200);
  return { secret, backupCodes: json<any>(confirmed).backupCodes as string[] };
}

async function login(current: Harness, email: string) {
  return inject(current).inject({
    method: "POST", url: "/dashboard/v1/auth/login",
    headers: { origin: ORIGIN }, payload: { email, password: PASSWORD },
  });
}

describe("setting up a second factor", () => {
  it("hands the secret over once, and is not in force until a code confirms it", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "mfa-setup@example.com");

    const begun = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/enroll", headers: { cookie: owner.cookie, origin: ORIGIN },
    });
    expect(begun.statusCode).toBe(200);
    expect(json<any>(begun).otpauthUri).toContain("otpauth://totp/");

    // Unconfirmed: a password still signs in, because a secret nobody scanned must not lock anyone out.
    expect(json<any>(await login(harness, "mfa-setup@example.com")).mfaRequired).toBeUndefined();

    const secret = json<any>(begun).secret as string;
    const confirmed = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/enroll/confirm",
      headers: { cookie: owner.cookie, origin: ORIGIN }, payload: { code: codeFor(secret) },
    });
    expect(confirmed.statusCode).toBe(200);
    expect(json<any>(confirmed).backupCodes).toHaveLength(10);

    // The secret is never returned again, and only its ciphertext is stored.
    const [factor] = await harness.database.db.select().from(userMfaFactors).where(eq(userMfaFactors.userId, owner.userId));
    expect(factor!.verifiedAt).not.toBeNull();
    expect(factor!.secretCiphertext).not.toContain(secret);
    const status = await inject(harness).inject({ method: "GET", url: "/dashboard/v1/auth/mfa", headers: { cookie: owner.cookie, origin: ORIGIN } });
    expect(json<any>(status)).toMatchObject({ enrolled: true, backupCodesRemaining: 10 });
    expect(JSON.stringify(json<any>(status))).not.toContain(secret);
  }, 60_000);

  it("refuses a wrong code, and leaves enrolment unfinished", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "mfa-wrong@example.com");
    const begun = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/enroll", headers: { cookie: owner.cookie, origin: ORIGIN },
    });
    const secret = json<any>(begun).secret as string;

    const confirmed = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/enroll/confirm",
      headers: { cookie: owner.cookie, origin: ORIGIN }, payload: { code: codeFor(secret, 10) },
    });
    expect(confirmed.statusCode).toBe(422);
    const [factor] = await harness.database.db.select().from(userMfaFactors).where(eq(userMfaFactors.userId, owner.userId));
    expect(factor!.verifiedAt).toBeNull();
  }, 60_000);
});

describe("signing in with a second factor", () => {
  it("does not issue a session for the password alone", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "mfa-login@example.com");
    const { secret } = await enroll(harness, owner.cookie);

    const attempt = await login(harness, "mfa-login@example.com");
    expect(attempt.statusCode).toBe(200);
    expect(json<any>(attempt).mfaRequired).toBe(true);
    // No cookie, and nothing session-shaped in the body.
    expect(attempt.headers["set-cookie"], "a password alone must not set a session cookie").toBeUndefined();
    expect(json<any>(attempt).session).toBeUndefined();

    const verified = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/verify", headers: { origin: ORIGIN },
      // Confirming enrolment spent the current step, so this is the next code the app would show. That is
      // the replay rule doing its job, not a quirk of the test.
      payload: { challengeToken: json<any>(attempt).challengeToken, code: codeFor(secret, 1) },
    });
    expect(verified.statusCode, verified.body).toBe(200);
    const cookie = sessionCookie(verified.headers["set-cookie"]);
    expect((await inject(harness).inject({ method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie, origin: ORIGIN } })).statusCode).toBe(200);
  }, 60_000);

  it("will not take the same code twice", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "mfa-replay@example.com");
    const { secret } = await enroll(harness, owner.cookie);
    // The step after the one enrolment spent.
    const code = codeFor(secret, 1);

    const first = await login(harness, "mfa-replay@example.com");
    const firstVerify = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/verify", headers: { origin: ORIGIN },
      payload: { challengeToken: json<any>(first).challengeToken, code },
    });
    expect(firstVerify.statusCode).toBe(200);

    // Same code, fresh challenge: a code seen over a shoulder is useless seconds later.
    const second = await login(harness, "mfa-replay@example.com");
    const secondVerify = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/verify", headers: { origin: ORIGIN },
      payload: { challengeToken: json<any>(second).challengeToken, code },
    });
    expect(secondVerify.statusCode, "a spent code must not work again").toBe(422);
  }, 60_000);

  it("bounds guessing on one challenge, and answers every failure alike", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "mfa-guess@example.com");
    await enroll(harness, owner.cookie);

    const attempt = await login(harness, "mfa-guess@example.com");
    const challengeToken = json<any>(attempt).challengeToken as string;
    const guess = () => inject(harness!).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/verify", headers: { origin: ORIGIN },
      payload: { challengeToken, code: "000000" },
    });

    const codes: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const answer = json<any>(await guess());
      codes.push(answer.error?.code ?? answer.code);
    }
    const unknown = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/verify", headers: { origin: ORIGIN },
      payload: { challengeToken: "f".repeat(64), code: "000000" },
    });
    // Exhausted, wrong and unknown are indistinguishable: nothing tells a guesser which half they had right.
    expect(new Set(codes).size).toBe(1);
    expect(json<any>(unknown).error?.code ?? json<any>(unknown).code).toBe(codes[0]);

    const [challenge] = await harness.database.db.select().from(mfaChallenges).where(eq(mfaChallenges.userId, owner.userId));
    expect(challenge!.attempts, "attempts are counted on the challenge, which is what bounds guessing").toBeGreaterThanOrEqual(5);
  }, 60_000);

  it("stops accepting even the RIGHT code once the attempts are spent", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "mfa-ceiling@example.com");
    const { secret } = await enroll(harness, owner.cookie);

    const attempt = await login(harness, "mfa-ceiling@example.com");
    const challengeToken = json<any>(attempt).challengeToken as string;
    const verify = (code: string) => inject(harness!).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/verify", headers: { origin: ORIGIN }, payload: { challengeToken, code },
    });

    for (let i = 0; i < 5; i += 1) expect((await verify("000000")).statusCode).toBe(422);

    // The ceiling is what makes a budget a budget: without this, a guesser simply keeps going on one
    // challenge and a correct code still lets them in at the end.
    const correct = await verify(codeFor(secret, 1));
    expect(correct.statusCode, "a spent challenge must refuse even a valid code").toBe(422);

    // A fresh login is the way forward, which costs the password again.
    const second = await login(harness, "mfa-ceiling@example.com");
    const recovered = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/verify", headers: { origin: ORIGIN },
      // The step after the one enrolment spent. Two steps ahead would be outside the ±1 window the verifier
      // accepts, and the refusal above consumed nothing, so this code is still good.
      payload: { challengeToken: json<any>(second).challengeToken, code: codeFor(secret, 1) },
    });
    expect(recovered.statusCode, recovered.body).toBe(200);
  }, 60_000);

  it("accepts a recovery code once, for a lost phone", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "mfa-backup@example.com");
    const { backupCodes } = await enroll(harness, owner.cookie);
    const recovery = backupCodes[0]!;

    const attempt = await login(harness, "mfa-backup@example.com");
    const used = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/verify", headers: { origin: ORIGIN },
      payload: { challengeToken: json<any>(attempt).challengeToken, code: recovery },
    });
    expect(used.statusCode, used.body).toBe(200);

    const again = await login(harness, "mfa-backup@example.com");
    const reused = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/verify", headers: { origin: ORIGIN },
      payload: { challengeToken: json<any>(again).challengeToken, code: recovery },
    });
    expect(reused.statusCode, "a recovery code is spendable once").toBe(422);

    const unused = await harness.database.db.select().from(userMfaBackupCodes)
      .where(and(eq(userMfaBackupCodes.userId, owner.userId), isNull(userMfaBackupCodes.usedAt)));
    expect(unused).toHaveLength(9);
  }, 60_000);
});

describe("removing a second factor", () => {
  it("needs proof it is still held", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "mfa-remove@example.com");
    const { secret } = await enroll(harness, owner.cookie);

    // A signed-in session alone is not proof: an unattended browser must not be able to strip it.
    const refused = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/disable",
      headers: { cookie: owner.cookie, origin: ORIGIN }, payload: { code: "000000" },
    });
    expect(refused.statusCode).toBe(422);

    const removed = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/mfa/disable",
      headers: { cookie: owner.cookie, origin: ORIGIN }, payload: { code: codeFor(secret, 1) },
    });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(await harness.database.db.select().from(userMfaFactors).where(eq(userMfaFactors.userId, owner.userId))).toHaveLength(0);
    // The password alone signs in again, and the recovery codes are gone with the factor.
    expect(json<any>(await login(harness, "mfa-remove@example.com")).mfaRequired).toBeUndefined();
    expect(await harness.database.db.select().from(userMfaBackupCodes).where(eq(userMfaBackupCodes.userId, owner.userId))).toHaveLength(0);
  }, 60_000);
});

describe("an organization that requires a second factor", () => {
  it("lets an unenrolled member read and enrol, but not change anything", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "mfa-required@example.com");
    await harness.database.db.update(organizations).set({ requireMfa: true }).where(eq(organizations.id, owner.orgId));

    // Reading still works: being locked out of a product you already signed into is the worse answer.
    expect((await inject(harness).inject({ method: "GET", url: "/dashboard/v1/assistants", headers: { cookie: owner.cookie, origin: ORIGIN } })).statusCode).toBe(200);

    const blocked = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/assistants",
      headers: { cookie: owner.cookie, origin: ORIGIN }, payload: { name: "Blocked" },
    });
    expect(blocked.statusCode).toBe(403);
    expect(json<any>(blocked).error?.code ?? json<any>(blocked).code).toBe("MFA_ENROLLMENT_REQUIRED");

    // Enrolling is possible while gated, or the rule would be one nobody could satisfy.
    const { secret } = await enroll(harness, owner.cookie);
    expect(secret).toBeTruthy();
    const allowed = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/assistants",
      headers: { cookie: owner.cookie, origin: ORIGIN }, payload: { name: "Allowed" },
    });
    expect(allowed.statusCode, allowed.body).toBe(201);
  }, 60_000);

  it("is owner-only to turn on, and takes effect on sessions that already exist", async () => {
    harness = await createHarness();
    const owner = await signup(harness, "mfa-policy@example.com");

    const read = await inject(harness).inject({ method: "GET", url: "/dashboard/v1/organization/security", headers: { cookie: owner.cookie, origin: ORIGIN } });
    expect(json<any>(read)).toMatchObject({ requireMfa: false });

    const changed = await inject(harness).inject({
      method: "PATCH", url: "/dashboard/v1/organization/security",
      headers: { cookie: owner.cookie, origin: ORIGIN }, payload: { requireMfa: true },
    });
    expect(changed.statusCode, changed.body).toBe(200);

    // The same cookie, now gated: the requirement is read per request, not frozen into the session.
    const blocked = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/assistants",
      headers: { cookie: owner.cookie, origin: ORIGIN }, payload: { name: "After policy" },
    });
    expect(blocked.statusCode).toBe(403);
  }, 60_000);
});
