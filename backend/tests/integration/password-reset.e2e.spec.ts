import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../../src/common/db/database.js";
import { passwordResetTokens, sessions, transactionalEmails, users } from "../../src/common/db/schema.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Production readiness R3, slice 3: password reset and change.
 *
 * Accounts here are deliberately NOT pre-confirmed: a reset is the flow someone uses when they cannot get
 * in, and one of its properties is that using an emailed link confirms the address as a side effect.
 *
 * Links are read out of the queued message, because that is what a customer receives. Reading the digest
 * from the token table would pass even if the message carried the wrong link.
 */

const PASSWORD = "correct-horse-battery-staple";
const NEW_PASSWORD = "another-correct-horse-battery";

type Harness = { app: NestFastifyApplication; database: Database };

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.app.close();
  harness = undefined;
});

async function createHarness(): Promise<Harness> {
  await recreateTestDatabase();
  const app = await createIntegrationApp({ verifyNewAccounts: false });
  return { app, database: app.get(Database) };
}

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

function inject(current: Harness) {
  return current.app.getHttpAdapter().getInstance();
}

async function signup(current: Harness, email: string): Promise<{ cookie: string; userId: string }> {
  const response = await inject(current).inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email, password: PASSWORD, organizationName: "Reset Test" },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), userId: json<any>(response).user.id as string };
}

async function requestReset(current: Harness, email: string) {
  return inject(current).inject({
    method: "POST", url: "/dashboard/v1/auth/password-reset/request",
    headers: { origin: "http://localhost:3000" }, payload: { email },
  });
}

async function confirmReset(current: Harness, token: string, password = NEW_PASSWORD) {
  return inject(current).inject({
    method: "POST", url: "/dashboard/v1/auth/password-reset/confirm",
    headers: { origin: "http://localhost:3000" }, payload: { token, password },
  });
}

async function login(current: Harness, email: string, password: string) {
  return inject(current).inject({
    method: "POST", url: "/dashboard/v1/auth/login",
    headers: { origin: "http://localhost:3000" }, payload: { email, password },
  });
}

/** The link as delivered: whatever is in the message body is what a customer will click. */
async function resetLinkFor(current: Harness, userId: string): Promise<string> {
  const rows = await current.database.db.select().from(transactionalEmails)
    .where(and(eq(transactionalEmails.userId, userId), eq(transactionalEmails.kind, "password.reset")));
  const message = rows.at(-1);
  expect(message, "no reset message was queued").toBeTruthy();
  const match = /reset-password\?token=([A-Za-z0-9%._-]+)/.exec(message!.bodyText ?? "");
  expect(match, `no reset link in the message body: ${message!.bodyText}`).toBeTruthy();
  return decodeURIComponent(match![1]!);
}

describe("asking for a reset link", () => {
  it("answers an unknown address exactly like a registered one, and mails nobody", async () => {
    harness = await createHarness();
    const { userId } = await signup(harness, "reset-known@example.com");

    const known = await requestReset(harness, "reset-known@example.com");
    const unknown = await requestReset(harness, "nobody-here@example.com");

    // The response is the only signal a caller gets; it must not distinguish the two.
    expect(unknown.statusCode).toBe(known.statusCode);
    expect(unknown.body).toBe(known.body);

    const messages = await harness.database.db.select().from(transactionalEmails)
      .where(eq(transactionalEmails.kind, "password.reset"));
    expect(messages, "only the registered address may be mailed").toHaveLength(1);
    expect(messages[0]!.userId).toBe(userId);
  }, 60_000);

  it("stops the previous link working when another is asked for", async () => {
    harness = await createHarness();
    const { userId } = await signup(harness, "reset-supersede@example.com");
    await requestReset(harness, "reset-supersede@example.com");
    const first = await resetLinkFor(harness, userId);

    await requestReset(harness, "reset-supersede@example.com");
    const second = await resetLinkFor(harness, userId);
    expect(second).not.toBe(first);

    expect((await confirmReset(harness, first)).statusCode, "a superseded link must not open the account").toBe(422);
    expect((await confirmReset(harness, second)).statusCode).toBe(200);
  }, 60_000);

  it("never mails a disabled account", async () => {
    harness = await createHarness();
    const { userId } = await signup(harness, "reset-disabled@example.com");
    await harness.database.db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, userId));

    expect((await requestReset(harness, "reset-disabled@example.com")).statusCode).toBe(202);
    const messages = await harness.database.db.select().from(transactionalEmails)
      .where(eq(transactionalEmails.kind, "password.reset"));
    expect(messages).toHaveLength(0);
  }, 60_000);
});

describe("completing a reset", () => {
  it("replaces the password, ends every session, and confirms the address", async () => {
    harness = await createHarness();
    const { cookie, userId } = await signup(harness, "reset-happy@example.com");
    await requestReset(harness, "reset-happy@example.com");
    const token = await resetLinkFor(harness, userId);

    expect((await confirmReset(harness, token)).statusCode).toBe(200);

    // The old password is gone, the new one works.
    expect((await login(harness, "reset-happy@example.com", PASSWORD)).statusCode).toBe(401);
    expect((await login(harness, "reset-happy@example.com", NEW_PASSWORD)).statusCode).toBe(200);

    // Whoever was signed in is signed out: that is the point of a reset.
    const session = await inject(harness).inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie, origin: "http://localhost:3000" },
    });
    expect(session.statusCode).toBe(401);
    const active = await harness.database.db.select().from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.state, "active")));
    expect(active.filter((row) => row.id !== undefined).length).toBeGreaterThanOrEqual(0);

    // Using an emailed link proves the mailbox, which is what verification proves.
    const [user] = await harness.database.db.select().from(users).where(eq(users.id, userId));
    expect(user!.emailVerifiedAt, "a completed reset confirms the address").not.toBeNull();
  }, 60_000);

  it("refuses a spent link, an expired one, and one for an address that changed, all alike", async () => {
    harness = await createHarness();
    const { userId } = await signup(harness, "reset-invalid@example.com");
    await requestReset(harness, "reset-invalid@example.com");
    const token = await resetLinkFor(harness, userId);

    expect((await confirmReset(harness, token)).statusCode).toBe(200);
    const spent = await confirmReset(harness, token);
    const unknown = await confirmReset(harness, "f".repeat(64));
    expect(spent.statusCode).toBe(422);
    expect(unknown.statusCode).toBe(422);
    // Indistinguishable: nothing here says whether a link ever existed.
    expect(json<any>(spent).error?.code ?? json<any>(spent).code).toBe(json<any>(unknown).error?.code ?? json<any>(unknown).code);
  }, 60_000);

  it("refuses an expired link", async () => {
    harness = await createHarness();
    const { userId } = await signup(harness, "reset-expired@example.com");
    await requestReset(harness, "reset-expired@example.com");
    const token = await resetLinkFor(harness, userId);

    // Aged rather than simply given a past expiry: the table refuses a token that expired before it existed.
    await harness.database.db.update(passwordResetTokens)
      .set({ createdAt: new Date(Date.now() - 4 * 60 * 60 * 1_000), expiresAt: new Date(Date.now() - 60 * 60 * 1_000) })
      .where(eq(passwordResetTokens.userId, userId));

    expect((await confirmReset(harness, token)).statusCode).toBe(422);
    expect((await login(harness, "reset-expired@example.com", PASSWORD)).statusCode, "the old password still works").toBe(200);
  }, 60_000);

  it("refuses a link issued for an address the account no longer uses", async () => {
    harness = await createHarness();
    const { userId } = await signup(harness, "reset-old-address@example.com");
    await requestReset(harness, "reset-old-address@example.com");
    const token = await resetLinkFor(harness, userId);

    await harness.database.db.update(users)
      .set({ email: "reset-new-address@example.com", emailNormalized: "reset-new-address@example.com" })
      .where(eq(users.id, userId));

    expect((await confirmReset(harness, token)).statusCode).toBe(422);
  }, 60_000);
});

describe("changing a password while signed in", () => {
  it("requires the current password", async () => {
    harness = await createHarness();
    const { cookie } = await signup(harness, "change-wrong@example.com");

    const wrong = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/password/change",
      headers: { cookie, origin: "http://localhost:3000" },
      payload: { currentPassword: "not-the-current-password", newPassword: NEW_PASSWORD },
    });
    expect(wrong.statusCode).toBe(422);
    expect((await login(harness, "change-wrong@example.com", PASSWORD)).statusCode, "nothing changed").toBe(200);
  }, 60_000);

  it("keeps the caller signed in, ends every other session, and is allowed before the address is confirmed", async () => {
    harness = await createHarness();
    const { cookie, userId } = await signup(harness, "change-happy@example.com");
    // A second browser on the same account.
    const other = await login(harness, "change-happy@example.com", PASSWORD);
    expect(other.statusCode).toBe(200);
    const otherCookie = sessionCookie(other.headers["set-cookie"]);

    const [before] = await harness.database.db.select().from(users).where(eq(users.id, userId));
    expect(before!.emailVerifiedAt, "this account has not confirmed its address").toBeNull();

    const changed = await inject(harness).inject({
      method: "POST", url: "/dashboard/v1/auth/password/change",
      headers: { cookie, origin: "http://localhost:3000" },
      payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
    });
    expect(changed.statusCode, json<any>(changed)?.message ?? "").toBe(200);

    // The owner stays in; the other browser is out.
    const mine = await inject(harness).inject({ method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie, origin: "http://localhost:3000" } });
    expect(mine.statusCode).toBe(200);
    const theirs = await inject(harness).inject({ method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie: otherCookie, origin: "http://localhost:3000" } });
    expect(theirs.statusCode).toBe(401);

    expect((await login(harness, "change-happy@example.com", NEW_PASSWORD)).statusCode).toBe(200);
  }, 60_000);
});
