import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { RedisService } from "../../src/common/redis/redis.service.js";
import { organizationMemberships, organizations, sessions } from "../../src/common/db/schema.js";
import { sha256 } from "../../src/common/security/hashing.js";
import { AuthService } from "../../src/modules/auth/auth.service.js";
import { loginAttemptKey } from "../../src/modules/auth/login-attempt-limiter.service.js";
import { newId } from "../../src/common/security/ids.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

type SessionInfo = {
  user: { id: string; email: string };
  organization: { id: string; name: string; slug: string };
  role: string;
  permissions: string[];
  organizations: Array<{ id: string; name: string; slug: string; role: string }>;
  session: { id: string; expiresAt: string; idleExpiresAt: string };
};

async function signup(app: NestFastifyApplication, email = "auth-owner@example.com") {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: {
      email,
      password: "correct-horse-battery-staple",
      firstName: "Auth",
      lastName: "Owner",
      organizationName: "Auth Org",
    },
  });
  expect(response.statusCode).toBe(201);
  return { response, cookie: sessionCookie(response.headers["set-cookie"]), body: json<SessionInfo>(response) };
}

async function login(app: NestFastifyApplication, email = "auth-owner@example.com") {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/login",
    payload: { email, password: "correct-horse-battery-staple" },
  });
  expect(response.statusCode).toBe(200);
  return { response, cookie: sessionCookie(response.headers["set-cookie"]), body: json<SessionInfo>(response) };
}

describe.sequential("dashboard authentication sessions", () => {
  let app: NestFastifyApplication;
  let database: Database;
  let redis: RedisService;
  let authService: AuthService;
  let cookie = "";
  let userId = "";
  let primaryOrgId = "";
  let secondOrgId = "";
  let retentionSessionId = "";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    database = app.get(Database);
    redis = app.get(RedisService);
    authService = app.get(AuthService);
    await redis.client.del(loginAttemptKey("auth-owner@example.com"));
  });

  afterAll(async () => {
    await app?.close();
  });

  it("creates the owner/org/membership/session atomically and never returns the raw session token", async () => {
    const created = await signup(app);
    cookie = created.cookie;
    userId = created.body.user.id;
    primaryOrgId = created.body.organization.id;

    expect(created.body.role).toBe("owner");
    expect(created.body.permissions).toEqual(["*"]);
    expect(created.body.organizations).toEqual([
      expect.objectContaining({ id: primaryOrgId, role: "owner" }),
    ]);
    expect(created.body.session.id).toMatch(/^sess_/);
    expect(new Date(created.body.session.idleExpiresAt).getTime()).toBeLessThanOrEqual(new Date(created.body.session.expiresAt).getTime());
    expect(created.response.body).not.toContain("sessionToken");
    expect(created.response.body).not.toContain("passwordHash");

    const setCookie = String(created.response.headers["set-cookie"]);
    expect(setCookie).toContain("acalys_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).not.toContain("Secure");
  });

  it("accepts the newly issued session when PostgreSQL returns authority time as a computed value", async () => {
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: "/dashboard/v1/auth/session",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(json<SessionInfo>(response).session.id).toMatch(/^sess_/);
  });

  it("normalizes email identity and keeps invalid-login responses generic", async () => {
    const duplicate = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/auth/signup",
      payload: {
        email: " AUTH-OWNER@EXAMPLE.COM ",
        password: "another-secure-password",
        organizationName: "Duplicate",
      },
    });
    expect(duplicate.statusCode).toBe(409);

    const missing = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/auth/login",
      payload: { email: "missing@example.com", password: "wrong-password" },
    });
    const wrong = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/auth/login",
      payload: { email: "auth-owner@example.com", password: "wrong-password" },
    });
    expect(missing.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(json<any>(missing).error.code).toBe("INVALID_CREDENTIALS");
    expect(json<any>(wrong).error.code).toBe("INVALID_CREDENTIALS");
    expect(json<any>(missing).error.message).toBe(json<any>(wrong).error.message);
  });

  it("rolls back session creation when response-context assembly fails before commit", async () => {
    const key = loginAttemptKey("auth-owner@example.com");
    await redis.client.del(key);
    const before = await database.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.state, "active")));

    const service = authService as any;
    const original = service.listOrganizationMemberships;
    service.listOrganizationMemberships = async () => { throw new Error("fault-injected session context read failure"); };
    try {
      const response = await app.getHttpAdapter().getInstance().inject({
        method: "POST",
        url: "/dashboard/v1/auth/login",
        payload: { email: "auth-owner@example.com", password: "correct-horse-battery-staple" },
      });
      expect(response.statusCode).toBe(500);
    } finally {
      service.listOrganizationMemberships = original;
      await redis.client.del(key);
    }

    const after = await database.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.state, "active")));
    expect(after).toHaveLength(before.length);
  });

  it("enforces a distributed per-account login attempt budget without revealing account existence", async () => {
    const key = loginAttemptKey("auth-owner@example.com");
    await redis.client.del(key);
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await app.getHttpAdapter().getInstance().inject({
          method: "POST",
          url: "/dashboard/v1/auth/login",
          payload: { email: "auth-owner@example.com", password: "wrong-password" },
        });
        expect(response.statusCode).toBe(401);
        expect(json<any>(response).error.code).toBe("INVALID_CREDENTIALS");
      }

      const blocked = await app.getHttpAdapter().getInstance().inject({
        method: "POST",
        url: "/dashboard/v1/auth/login",
        payload: { email: "auth-owner@example.com", password: "still-wrong" },
      });
      expect(blocked.statusCode).toBe(429);
      expect(json<any>(blocked).error).toMatchObject({
        code: "LOGIN_RATE_LIMITED",
        retryable: true,
        details: { retryAfterSeconds: 600 },
      });
      expect(blocked.headers["retry-after"]).toBe("600");

      // A hard account lockout would let an attacker deny service to a victim just by consuming
      // the failure budget. Correct credentials remain recoverable and atomically clear it.
      const correctWhileLimited = await app.getHttpAdapter().getInstance().inject({
        method: "POST",
        url: "/dashboard/v1/auth/login",
        payload: { email: "auth-owner@example.com", password: "correct-horse-battery-staple" },
      });
      expect(correctWhileLimited.statusCode).toBe(200);
      cookie = sessionCookie(correctWhileLimited.headers["set-cookie"]);
      expect(await redis.client.exists(key)).toBe(0);
    } finally {
      await redis.client.del(key);
    }

    const recovered = await login(app);
    cookie = recovered.cookie;
  });

  it("clears failed-login budget after correct credentials even when the account has no active organization", async () => {
    const email = "auth-no-org@example.com";
    const created = await signup(app, email);
    const orphanUserId = created.body.user.id;
    const orphanOrgId = created.body.organization.id;
    const key = loginAttemptKey(email);

    await database.db.delete(organizationMemberships)
      .where(and(eq(organizationMemberships.userId, orphanUserId), eq(organizationMemberships.orgId, orphanOrgId)));
    await redis.client.del(key);

    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const failed = await app.getHttpAdapter().getInstance().inject({
          method: "POST",
          url: "/dashboard/v1/auth/login",
          payload: { email, password: "wrong-password" },
        });
        expect(failed.statusCode).toBe(401);
      }

      const correct = await app.getHttpAdapter().getInstance().inject({
        method: "POST",
        url: "/dashboard/v1/auth/login",
        payload: { email, password: "correct-horse-battery-staple" },
      });
      expect(correct.statusCode).toBe(403);
      expect(json<any>(correct).error.code).toBe("NO_ORGANIZATION");
      expect(await redis.client.exists(key)).toBe(0);
    } finally {
      await redis.client.del(key);
    }
  });

  it("reflects live role changes without issuing a new session", async () => {
    await database.db.update(organizationMemberships)
      .set({ role: "viewer", updatedAt: new Date() })
      .where(eq(organizationMemberships.orgId, primaryOrgId));

    const response = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: "/dashboard/v1/auth/session",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const body = json<SessionInfo>(response);
    expect(body.role).toBe("viewer");
    expect(body.permissions).toContain("assistant:read");
    expect(body.permissions).not.toContain("assistant:write");

    await database.db.update(organizationMemberships)
      .set({ role: "owner", updatedAt: new Date() })
      .where(eq(organizationMemberships.orgId, primaryOrgId));
  });

  it("enforces session-to-membership ownership in PostgreSQL even for direct SQL", async () => {
    const foreignOrgId = newId("organization");
    await database.db.insert(organizations).values({ id: foreignOrgId, name: "Foreign Org", slug: `foreign-${foreignOrgId.slice(-8)}` });

    await expect(database.db.insert(sessions).values({
      id: newId("session"),
      tokenHash: sha256("cross-org-session-token"),
      userId,
      orgId: foreignOrgId,
      expiresAt: new Date(Date.now() + 3_600_000),
    })).rejects.toSatisfy((err: any) => err.code === "23503" || err.cause?.code === "23503");
  });

  it("database rejects impossible session revocation state directly", async () => {
    const future = new Date(Date.now() + 3_600_000);
    await expect(database.db.insert(sessions).values({
      id: newId("session"),
      tokenHash: sha256("invalid-active-reason"),
      userId,
      orgId: primaryOrgId,
      expiresAt: future,
      revokedReason: "logout",
    })).rejects.toSatisfy((err: any) => err.code === "23514" || err.cause?.code === "23514");

    await expect(database.db.insert(sessions).values({
      id: newId("session"),
      tokenHash: sha256("invalid-revoked-no-reason"),
      userId,
      orgId: primaryOrgId,
      state: "revoked",
      expiresAt: future,
      revokedAt: new Date(),
      revokedReason: "invalid_reason",
    })).rejects.toSatisfy((err: any) => err.code === "23514" || err.cause?.code === "23514");
  });

  it("switches organizations by rotating the session instead of mutating org_id in place", async () => {
    secondOrgId = newId("organization");
    await database.db.transaction(async (tx) => {
      await tx.insert(organizations).values({
        id: secondOrgId,
        name: "Second Workspace",
        slug: `second-${secondOrgId.slice(-8)}`,
      });
      await tx.insert(organizationMemberships).values({ orgId: secondOrgId, userId, role: "admin" });
    });

    const before = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie },
    });
    const oldSessionId = json<SessionInfo>(before).session.id;

    const switched = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/auth/switch-organization",
      headers: { cookie },
      payload: { organizationId: secondOrgId },
    });
    expect(switched.statusCode).toBe(200);
    const body = json<SessionInfo>(switched);
    expect(body.organization.id).toBe(secondOrgId);
    expect(body.role).toBe("admin");
    expect(body.session.id).not.toBe(oldSessionId);
    expect(body.organizations.map((org) => org.id)).toEqual(expect.arrayContaining([primaryOrgId, secondOrgId]));

    const oldCookieAttempt = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie },
    });
    expect(oldCookieAttempt.statusCode).toBe(401);
    expect(oldCookieAttempt.headers["set-cookie"]).toBeUndefined();

    const switchedExpiry = new Date(body.session.expiresAt).getTime();
    const [oldSession] = await database.db
      .select({ expiresAt: sessions.expiresAt, state: sessions.state, revokedReason: sessions.revokedReason })
      .from(sessions)
      .where(eq(sessions.id, oldSessionId));
    expect(oldSession).toBeDefined();
    expect(switchedExpiry).toBe(oldSession!.expiresAt.getTime());
    expect(oldSession).toMatchObject({ state: "revoked", revokedReason: "organization_switch" });

    cookie = sessionCookie(switched.headers["set-cookie"]);
  });

  it("rolls back organization rotation if successor response context cannot be assembled", async () => {
    const before = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie },
    });
    expect(before.statusCode).toBe(200);
    const beforeBody = json<SessionInfo>(before);
    expect(beforeBody.organization.id).toBe(secondOrgId);

    const service = authService as any;
    const original = service.listOrganizationMemberships;
    service.listOrganizationMemberships = async () => { throw new Error("fault-injected switch context read failure"); };
    try {
      const failed = await app.getHttpAdapter().getInstance().inject({
        method: "POST",
        url: "/dashboard/v1/auth/switch-organization",
        headers: { cookie },
        payload: { organizationId: primaryOrgId },
      });
      expect(failed.statusCode).toBe(500);
    } finally {
      service.listOrganizationMemberships = original;
    }

    const stillValid = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie },
    });
    expect(stillValid.statusCode).toBe(200);
    expect(json<SessionInfo>(stillValid).session.id).toBe(beforeBody.session.id);
    expect(json<SessionInfo>(stillValid).organization.id).toBe(secondOrgId);
  });

  it("allows only one successor when the same session races two organization switches", async () => {
    // Start from a fresh session in the first org so both requests present the exact same token.
    const fresh = await login(app);
    const raceCookie = fresh.cookie;
    const raceSessionId = fresh.body.session.id;

    const [first, second] = await Promise.all([
      app.getHttpAdapter().getInstance().inject({
        method: "POST",
        url: "/dashboard/v1/auth/switch-organization",
        headers: { cookie: raceCookie },
        payload: { organizationId: secondOrgId },
      }),
      app.getHttpAdapter().getInstance().inject({
        method: "POST",
        url: "/dashboard/v1/auth/switch-organization",
        headers: { cookie: raceCookie },
        payload: { organizationId: secondOrgId },
      }),
    ]);

    const statuses = [first.statusCode, second.statusCode].sort();
    expect(statuses).toEqual([200, 401]);
    const winner = first.statusCode === 200 ? first : second;
    const winnerBody = json<SessionInfo>(winner);
    expect(winnerBody.session.id).not.toBe(raceSessionId);

    const activeSuccessors = await database.db
      .select({ id: sessions.id, orgId: sessions.orgId })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.state, "active")));
    expect(activeSuccessors.filter((row) => row.orgId === secondOrgId && row.id === winnerBody.session.id)).toHaveLength(1);

    cookie = sessionCookie(winner.headers["set-cookie"]);
  });

  it("enforces the configured active-session cap under concurrent successful logins", async () => {
    const responses = await Promise.all(Array.from({ length: 8 }, () => login(app)));
    cookie = responses.at(-1)!.cookie;

    const activeRows = await database.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.state, "active")));
    expect(activeRows).toHaveLength(5);
    const trimmed = await database.db
      .select({ reason: sessions.revokedReason })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.state, "revoked"), eq(sessions.revokedReason, "active_session_limit")));
    expect(trimmed.length).toBeGreaterThan(0);
  });

  it("enforces the configured active-session cap under repeated successful logins", async () => {
    const loginCookies: string[] = [];
    for (let index = 0; index < 7; index += 1) {
      loginCookies.push((await login(app)).cookie);
    }
    cookie = loginCookies.at(-1)!;

    const active = await database.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, userId));
    const activeRows = await database.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.state, "active")));
    expect(active.length).toBeGreaterThan(5);
    expect(activeRows.length).toBe(5);
  });

  it("lists only the user's valid active sessions and can revoke another session without killing the current one", async () => {
    const another = await login(app);
    const anotherSessionId = another.body.session.id;
    const current = await login(app);
    cookie = current.cookie;

    const list = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/sessions", headers: { cookie },
    });
    expect(list.statusCode).toBe(200);
    const rows = json<Array<{ id: string; current: boolean; userAgent: string | null }>>(list);
    expect(rows.some((row) => row.id === current.body.session.id && row.current)).toBe(true);
    expect(rows.some((row) => row.id === anotherSessionId)).toBe(true);

    const revoke = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/auth/sessions/${anotherSessionId}`, headers: { cookie },
    });
    expect(revoke.statusCode).toBe(200);
    expect(json<any>(revoke)).toEqual({ ok: true, current: false });
    const [revokedRow] = await database.db
      .select({ reason: sessions.revokedReason })
      .from(sessions)
      .where(eq(sessions.id, anotherSessionId));
    expect(revokedRow?.reason).toBe("user_session_management");
    retentionSessionId = anotherSessionId;

    const stillCurrent = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie },
    });
    expect(stillCurrent.statusCode).toBe(200);
  });

  it("purges only revoked session metadata older than the configured retention window", async () => {
    expect(retentionSessionId).not.toBe("");
    const now = Date.now();
    const recentSessionId = newId("session");
    const oldSessionId = newId("session");
    await database.db.insert(sessions).values({
      id: recentSessionId,
      tokenHash: sha256("recent-revoked-retention-token"),
      userId,
      orgId: primaryOrgId,
      state: "revoked",
      revokedReason: "logout",
      createdAt: new Date(now - 3 * 86_400_000),
      lastSeenAt: new Date(now - 2 * 86_400_000),
      expiresAt: new Date(now + 7 * 86_400_000),
      revokedAt: new Date(now - 1 * 86_400_000),
      updatedAt: new Date(now - 1 * 86_400_000),
    });

    await database.db.insert(sessions).values({
      id: oldSessionId,
      tokenHash: sha256("old-revoked-retention-token"),
      userId,
      orgId: primaryOrgId,
      state: "revoked",
      revokedReason: "logout",
      createdAt: new Date(now - 110 * 86_400_000),
      lastSeenAt: new Date(now - 105 * 86_400_000),
      expiresAt: new Date(now - 100 * 86_400_000),
      revokedAt: new Date(now - 95 * 86_400_000),
      updatedAt: new Date(now - 95 * 86_400_000),
    });

    expect(await authService.purgeRevokedSessions()).toBeGreaterThanOrEqual(1);
    const oldRemaining = await database.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, oldSessionId));
    const recentRemaining = await database.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, recentSessionId));
    expect(oldRemaining).toHaveLength(0);
    expect(recentRemaining).toHaveLength(1);
  });

  it("revoking the current session clears its cookie and immediately makes it unusable", async () => {
    const current = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie },
    });
    expect(current.statusCode).toBe(200);
    const sessionId = json<SessionInfo>(current).session.id;

    const revoke = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/auth/sessions/${sessionId}`, headers: { cookie },
    });
    expect(revoke.statusCode).toBe(200);
    expect(json<any>(revoke)).toEqual({ ok: true, current: true });
    expect(String(revoke.headers["set-cookie"])).toContain("acalys_session=");

    const rejected = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie },
    });
    expect(rejected.statusCode).toBe(401);
    cookie = (await login(app)).cookie;
  });

  it("absolute expiry fails closed independently of recent activity", async () => {
    const sessionId = newId("session");
    const token = "absolute-expired-session-token";
    const now = Date.now();
    await database.db.insert(sessions).values({
      id: sessionId,
      tokenHash: sha256(token),
      userId,
      orgId: primaryOrgId,
      state: "active",
      createdAt: new Date(now - 10_800_000),
      expiresAt: new Date(now - 3_600_000),
      lastSeenAt: new Date(now - 5_400_000),
      updatedAt: new Date(),
    });
    cookie = `acalys_session=${token}`;

    const expired = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie },
    });
    expect(expired.statusCode).toBe(401);
    const [persisted] = await database.db
      .select({ state: sessions.state, revokedReason: sessions.revokedReason })
      .from(sessions)
      .where(eq(sessions.id, sessionId));
    expect(persisted).toMatchObject({ state: "revoked", revokedReason: "absolute_expired" });
    cookie = (await login(app)).cookie;
  });

  it("idle-expired sessions fail closed, are revoked durably, and do not mutate the browser cookie", async () => {
    const sessionId = newId("session");
    const token = "idle-expired-session-token";
    const now = Date.now();
    await database.db.insert(sessions).values({
      id: sessionId,
      tokenHash: sha256(token),
      userId,
      orgId: primaryOrgId,
      state: "active",
      createdAt: new Date(now - 7_200_000),
      expiresAt: new Date(now + 3_600_000),
      lastSeenAt: new Date(now - 3_600_000),
      updatedAt: new Date(),
    });
    cookie = `acalys_session=${token}`;

    const expired = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie },
    });
    expect(expired.statusCode).toBe(401);
    expect(expired.headers["set-cookie"]).toBeUndefined();

    const [persisted] = await database.db
      .select({ state: sessions.state, revokedAt: sessions.revokedAt, revokedReason: sessions.revokedReason })
      .from(sessions)
      .where(eq(sessions.id, sessionId));
    expect(persisted).toMatchObject({ state: "revoked", revokedReason: "idle_expired" });
    expect(persisted?.revokedAt).toBeInstanceOf(Date);

    cookie = (await login(app)).cookie;
  });

  it("membership deletion invalidates its sessions through the database ownership relationship", async () => {
    const switched = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/auth/switch-organization",
      headers: { cookie },
      payload: { organizationId: secondOrgId },
    });
    expect(switched.statusCode).toBe(200);
    const secondCookie = sessionCookie(switched.headers["set-cookie"]);
    const secondSession = json<SessionInfo>(switched).session.id;

    await database.db.delete(organizationMemberships).where(eq(organizationMemberships.orgId, secondOrgId));
    const rows = await database.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, secondSession));
    expect(rows).toHaveLength(0);

    const rejected = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie: secondCookie },
    });
    expect(rejected.statusCode).toBe(401);

    cookie = (await login(app)).cookie;
  });

  it("logout-all revokes every active session for the account and makes the current cookie unusable", async () => {
    await login(app);
    await login(app);
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/logout-all", headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(json<any>(response).revokedCount).toBeGreaterThanOrEqual(1);

    const remaining = await database.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.state, "active")));
    expect(remaining).toHaveLength(0);
    const logoutAllRows = await database.db
      .select({ reason: sessions.revokedReason })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.revokedReason, "logout_all")));
    expect(logoutAllRows.length).toBeGreaterThan(0);

    const rejected = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie },
    });
    expect(rejected.statusCode).toBe(401);
  });
});
