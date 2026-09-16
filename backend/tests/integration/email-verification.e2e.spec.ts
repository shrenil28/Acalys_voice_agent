import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, isNull } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../../src/common/db/database.js";
import { emailVerificationTokens, transactionalEmails, users } from "../../src/common/db/schema.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Production readiness R3, slice 2: email verification end to end.
 *
 * The token is read back out of the QUEUED MESSAGE rather than from the database, because that is what a
 * customer actually receives. A test that pulled the digest out of the token table would pass even if the
 * link in the message were wrong.
 */

type Harness = { app: NestFastifyApplication; database: Database };

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.app.close();
  harness = undefined;
});

async function createHarness(): Promise<Harness> {
  await recreateTestDatabase();
  // The one suite that must see genuinely unverified accounts: everywhere else the helper confirms the
  // address on signup, so those suites test their own behaviour rather than this gate.
  const app = await createIntegrationApp({ verifyNewAccounts: false });
  return { app, database: app.get(Database) };
}

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

async function signup(current: Harness, email: string): Promise<{ cookie: string; userId: string }> {
  const response = await current.app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email, password: "correct-horse-battery-staple", organizationName: "Verification Test" },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), userId: json<any>(response).user.id as string };
}

/** The link as delivered: whatever is in the message body is what a customer will click. */
async function tokenFromQueuedMessage(current: Harness, userId: string): Promise<string> {
  const [message] = await current.database.db.select()
    .from(transactionalEmails)
    .where(and(eq(transactionalEmails.userId, userId), eq(transactionalEmails.kind, "email.verification")));
  expect(message, "no verification message was queued").toBeTruthy();
  const match = /verify-email\?token=([A-Za-z0-9%._-]+)/.exec(message!.bodyText ?? "");
  expect(match, `no verification link in the message body: ${message!.bodyText}`).toBeTruthy();
  return decodeURIComponent(match![1]!);
}

async function createAssistant(current: Harness, cookie: string) {
  return current.app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/assistants",
    headers: { cookie, origin: "http://localhost:3000" },
    payload: { name: "Gate probe" },
  });
}

describe("signing up", () => {
  it("queues exactly one verification message, in the same transaction as the account", async () => {
    harness = await createHarness();
    const { userId } = await signup(harness, "verify-queue@example.com");

    const messages = await harness.database.db.select().from(transactionalEmails).where(eq(transactionalEmails.userId, userId));
    expect(messages).toHaveLength(1);
    expect(messages[0]!.kind).toBe("email.verification");
    expect(messages[0]!.state).toBe("pending");

    const tokens = await harness.database.db.select().from(emailVerificationTokens).where(eq(emailVerificationTokens.userId, userId));
    expect(tokens).toHaveLength(1);
    // The raw token is never stored: only its digest, like a session token.
    expect(tokens[0]!.tokenHash).not.toContain("verify-email");
    expect(messages[0]!.bodyText).toContain("/verify-email?token=");
  }, 60_000);

  it("leaves the new account able to read and unable to change anything", async () => {
    harness = await createHarness();
    const { cookie } = await signup(harness, "verify-gate@example.com");

    const read = await harness.app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie, origin: "http://localhost:3000" },
    });
    expect(read.statusCode).toBe(200);

    const write = await createAssistant(harness, cookie);
    expect(write.statusCode).toBe(403);
    expect(json<any>(write).error?.code ?? json<any>(write).code).toBe("EMAIL_NOT_VERIFIED");
  }, 60_000);
});

describe("clicking the link", () => {
  it("verifies the address and unblocks changes", async () => {
    harness = await createHarness();
    const { cookie, userId } = await signup(harness, "verify-happy@example.com");
    const token = await tokenFromQueuedMessage(harness, userId);

    const verify = await harness.app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/verify-email", headers: { origin: "http://localhost:3000" }, payload: { token },
    });
    expect(verify.statusCode).toBe(200);
    expect(json<any>(verify)).toMatchObject({ ok: true, alreadyVerified: false });

    const [user] = await harness.database.db.select().from(users).where(eq(users.id, userId));
    expect(user!.emailVerifiedAt).not.toBeNull();

    const write = await createAssistant(harness, cookie);
    expect(write.statusCode, json<any>(write)?.message ?? "").toBe(201);
  }, 60_000);

  it("refuses the same link a second time, and says nothing about why", async () => {
    harness = await createHarness();
    const { userId } = await signup(harness, "verify-once@example.com");
    const token = await tokenFromQueuedMessage(harness, userId);
    const inject = harness.app.getHttpAdapter().getInstance();

    expect((await inject.inject({ method: "POST", url: "/dashboard/v1/auth/verify-email", headers: { origin: "http://localhost:3000" }, payload: { token } })).statusCode).toBe(200);

    const second = await inject.inject({ method: "POST", url: "/dashboard/v1/auth/verify-email", headers: { origin: "http://localhost:3000" }, payload: { token } });
    expect(second.statusCode).toBe(422);
    const unknown = await inject.inject({ method: "POST", url: "/dashboard/v1/auth/verify-email", headers: { origin: "http://localhost:3000" }, payload: { token: "f".repeat(64) } });
    // A spent token and a token that never existed are indistinguishable, so this cannot be used as an oracle.
    expect(unknown.statusCode).toBe(422);
    expect(json<any>(unknown).error?.code ?? json<any>(unknown).code).toBe(json<any>(second).error?.code ?? json<any>(second).code);
  }, 60_000);
});

describe("two clicks at the same moment", () => {
  it("spends the link once, however the two requests interleave", async () => {
    harness = await createHarness();
    const { userId } = await signup(harness, "verify-race@example.com");
    const token = await tokenFromQueuedMessage(harness, userId);
    const inject = harness.app.getHttpAdapter().getInstance();
    const click = () => inject.inject({
      method: "POST", url: "/dashboard/v1/auth/verify-email", headers: { origin: "http://localhost:3000" }, payload: { token },
    });

    // Both requests can read the token as unspent before either writes. What stops a double spend is the
    // consuming UPDATE requiring it to still be unconsumed -- the read check alone cannot decide this race.
    const [first, second] = await Promise.all([click(), click()]);

    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 422]);
    const tokens = await harness.database.db.select().from(emailVerificationTokens)
      .where(eq(emailVerificationTokens.userId, userId));
    expect(tokens.filter((row) => row.consumedAt !== null), "the link must be spent exactly once").toHaveLength(1);
  }, 60_000);
});

describe("a link that should no longer work", () => {
  it("refuses one that has expired", async () => {
    harness = await createHarness();
    const { userId } = await signup(harness, "verify-expired@example.com");
    const token = await tokenFromQueuedMessage(harness, userId);

    // Exactly what an old message in someone's inbox looks like a day later: issued two days ago, expired
    // one day ago. The row is aged rather than just given a past expiry, because the table's own CHECK
    // constraint (`expires_at > created_at`) correctly refuses a token that expired before it existed.
    await harness.database.db.update(emailVerificationTokens)
      .set({ createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1_000), expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1_000) })
      .where(eq(emailVerificationTokens.userId, userId));

    const verify = await harness.app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/verify-email", headers: { origin: "http://localhost:3000" }, payload: { token },
    });
    expect(verify.statusCode).toBe(422);

    const [user] = await harness.database.db.select().from(users).where(eq(users.id, userId));
    expect(user!.emailVerifiedAt, "an expired link must verify nothing").toBeNull();
  }, 60_000);

  it("refuses one issued for an address the account no longer uses", async () => {
    harness = await createHarness();
    const { userId } = await signup(harness, "verify-old-address@example.com");
    const token = await tokenFromQueuedMessage(harness, userId);

    // The address changed after the link was sent. A token proves the address it was ISSUED for, so it must
    // not confirm the new one -- otherwise changing an address would inherit the old address's proof.
    await harness.database.db.update(users)
      .set({ email: "verify-new-address@example.com", emailNormalized: "verify-new-address@example.com" })
      .where(eq(users.id, userId));

    const verify = await harness.app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/verify-email", headers: { origin: "http://localhost:3000" }, payload: { token },
    });
    expect(verify.statusCode).toBe(422);

    const [user] = await harness.database.db.select().from(users).where(eq(users.id, userId));
    expect(user!.emailVerifiedAt).toBeNull();
  }, 60_000);
});

describe("asking for another link", () => {
  it("stops the previous link working, so one mailbox holds one live link", async () => {
    harness = await createHarness();
    const { cookie, userId } = await signup(harness, "verify-resend@example.com");
    const firstToken = await tokenFromQueuedMessage(harness, userId);

    const resend = await harness.app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/verify-email/resend", headers: { cookie, origin: "http://localhost:3000" },
    });
    expect(resend.statusCode).toBe(202);

    const live = await harness.database.db.select().from(emailVerificationTokens)
      .where(and(eq(emailVerificationTokens.userId, userId), isNull(emailVerificationTokens.consumedAt)));
    expect(live).toHaveLength(2);

    const stale = await harness.app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/verify-email", headers: { origin: "http://localhost:3000" }, payload: { token: firstToken },
    });
    expect(stale.statusCode, "the superseded link must stop working").toBe(422);
  }, 60_000);

  it("queues nothing for an address that is already verified", async () => {
    harness = await createHarness();
    const { cookie, userId } = await signup(harness, "verify-again@example.com");
    const token = await tokenFromQueuedMessage(harness, userId);
    const inject = harness.app.getHttpAdapter().getInstance();
    await inject.inject({ method: "POST", url: "/dashboard/v1/auth/verify-email", headers: { origin: "http://localhost:3000" }, payload: { token } });

    const resend = await inject.inject({
      method: "POST", url: "/dashboard/v1/auth/verify-email/resend", headers: { cookie, origin: "http://localhost:3000" },
    });
    expect(resend.statusCode).toBe(202);
    expect(json<any>(resend).alreadyVerified).toBe(true);

    const messages = await harness.database.db.select().from(transactionalEmails).where(eq(transactionalEmails.userId, userId));
    expect(messages, "an already verified account must not be mailed again").toHaveLength(1);
  }, 60_000);
});
