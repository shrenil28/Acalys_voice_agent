import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { auditEvents, organizationMemberships, organizations, sessions, users } from "../../src/common/db/schema.js";
import type { Principal } from "../../src/common/http/request-context.js";
import { newId } from "../../src/common/security/ids.js";
import { AuthService } from "../../src/modules/auth/auth.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

type SessionInfo = {
  user: { id: string; email: string };
  organization: { id: string; name: string; slug: string };
  role: "owner" | "admin" | "editor" | "viewer" | "billing";
  organizations: Array<{ id: string; name: string; slug: string; role: string }>;
  session: { id: string; expiresAt: string; idleExpiresAt: string };
};

type SignupResult = {
  cookie: string;
  rawToken: string;
  body: SessionInfo;
  principal: Principal;
};

function rawToken(cookie: string): string {
  const value = cookie.split("=", 2)[1];
  if (!value) throw new Error("session cookie has no value");
  return decodeURIComponent(value);
}

async function signup(app: NestFastifyApplication, auth: AuthService, email: string, organizationName: string): Promise<SignupResult> {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: {
      email,
      password: "correct-horse-battery-staple",
      firstName: "Phase",
      lastName: "One",
      organizationName,
    },
  });
  expect(response.statusCode).toBe(201);
  const cookie = sessionCookie(response.headers["set-cookie"]);
  const token = rawToken(cookie);
  return { cookie, rawToken: token, body: json<SessionInfo>(response), principal: await auth.authenticateSession(token) };
}

async function countNamedOrganizations(database: Database, name: string): Promise<number> {
  const rows = await database.db.select({ id: organizations.id }).from(organizations).where(eq(organizations.name, name));
  return rows.length;
}

async function activeSessions(database: Database, userId: string) {
  return database.db.select({ id: sessions.id, orgId: sessions.orgId, expiresAt: sessions.expiresAt })
    .from(sessions)
    .where(and(eq(sessions.userId, userId), eq(sessions.state, "active")));
}

async function replaceSessionTimesForFixture(
  database: Database,
  sessionId: string,
  overrides: { createdAt?: Date; lastSeenAt?: Date; expiresAt?: Date },
): Promise<void> {
  await database.db.transaction(async (tx) => {
    const [row] = await tx.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1).for("update");
    if (!row) throw new Error("session fixture disappeared");
    await tx.delete(sessions).where(eq(sessions.id, sessionId));
    await tx.insert(sessions).values({
      ...row,
      ...overrides,
      updatedAt: overrides.lastSeenAt ?? row.updatedAt,
    });
  });
}

describe.sequential("organization creation session rotation", () => {
  let app: NestFastifyApplication;
  let database: Database;
  let auth: AuthService;
  let serial = 0;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    database = app.get(Database);
    auth = app.get(AuthService);
  });

  afterAll(async () => {
    await app?.close();
  });

  /**
   * A signed-up account whose address is confirmed.
   *
   * These tests are about tenancy derivation and session rotation, not about verification. Since production
   * readiness R3 slice 2, creating an ADDITIONAL organization is refused until the address is confirmed --
   * new tenant state is exactly what an unverified account may not create, while switching between
   * memberships it already has stays open. Confirming here keeps each test exercising the property it names
   * rather than the gate, which has its own tests.
   */
  async function fresh(prefix: string): Promise<SignupResult> {
    serial += 1;
    const created = await signup(app, auth, `${prefix}-${serial}@example.com`, `${prefix} ${serial}`);
    await database.db.update(users).set({ emailVerifiedAt: new Date() }).where(eq(users.id, created.body.user.id));
    return created;
  }

  it("inherits the exact original absolute expiry and invalidates the old credential", async () => {
    const created = await fresh("preserve-expiry");
    const result = await auth.createOrganization(created.principal, "Rotated Workspace", { requestId: "create-preserve-expiry" });

    expect(result.expiresAt.toISOString()).toBe(created.body.session.expiresAt);
    expect(result.session.expiresAt).toBe(created.body.session.expiresAt);
    expect(result.session.id).not.toBe(created.body.session.id);
    expect(result.organization.name).toBe("Rotated Workspace");

    await expect(auth.authenticateSession(created.rawToken)).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
    const active = await activeSessions(database, created.body.user.id);
    expect(active.filter((row) => row.id === result.session.id)).toHaveLength(1);
  });

  it("fails closed when absolute expiry occurs after guard authentication but before the transaction", async () => {
    const created = await fresh("absolute-race");
    const now = Date.now();
    await replaceSessionTimesForFixture(database, created.body.session.id, {
      createdAt: new Date(now - 7_200_000),
      lastSeenAt: new Date(now - 3_700_000),
      expiresAt: new Date(now - 3_600_000),
    });

    await expect(auth.createOrganization(created.principal, "Must Not Exist Absolute", {})).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
    expect(await countNamedOrganizations(database, "Must Not Exist Absolute")).toBe(0);
    expect(await activeSessions(database, created.body.user.id)).toHaveLength(1);
  });

  it("fails closed when idle expiry occurs after guard authentication but before the transaction", async () => {
    const created = await fresh("idle-race");
    const now = Date.now();
    await replaceSessionTimesForFixture(database, created.body.session.id, {
      createdAt: new Date(now - 7_200_000),
      lastSeenAt: new Date(now - 1_800_000),
    });

    await expect(auth.createOrganization(created.principal, "Must Not Exist Idle", {})).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
    expect(await countNamedOrganizations(database, "Must Not Exist Idle")).toBe(0);
  });

  it("rejects a revocation racing organization creation and leaves no orphan resources", async () => {
    const created = await fresh("revoked-race");
    const now = new Date();
    await database.db.update(sessions).set({
      state: "revoked",
      revokedAt: now,
      revokedReason: "logout",
      updatedAt: now,
    }).where(eq(sessions.id, created.body.session.id));

    await expect(auth.createOrganization(created.principal, "Must Not Exist Revoked", {})).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
    expect(await countNamedOrganizations(database, "Must Not Exist Revoked")).toBe(0);
  });

  it("rejects a disabled-user race before creating any tenant state", async () => {
    const created = await fresh("disabled-race");
    await database.db.update(users).set({ disabledAt: new Date(), updatedAt: new Date() }).where(eq(users.id, created.body.user.id));

    await expect(auth.createOrganization(created.principal, "Must Not Exist Disabled", {})).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
    expect(await countNamedOrganizations(database, "Must Not Exist Disabled")).toBe(0);
  });

  it("serializes two concurrent create requests from one session to exactly one successor", async () => {
    const created = await fresh("concurrent-create");
    const [first, second] = await Promise.allSettled([
      auth.createOrganization(created.principal, "Concurrent Winner A", { requestId: "concurrent-a" }),
      auth.createOrganization(created.principal, "Concurrent Winner B", { requestId: "concurrent-b" }),
    ]);
    const fulfilled = [first, second].filter((item): item is PromiseFulfilledResult<Awaited<ReturnType<AuthService["createOrganization"]>>> => item.status === "fulfilled");
    const rejected = [first, second].filter((item) => item.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const createdCount = (await countNamedOrganizations(database, "Concurrent Winner A")) + (await countNamedOrganizations(database, "Concurrent Winner B"));
    expect(createdCount).toBe(1);
    const active = await activeSessions(database, created.body.user.id);
    expect(active.filter((row) => row.id === fulfilled[0]!.value.session.id)).toHaveLength(1);
  });

  it("serializes organization-create racing organization-switch without two successors or orphan creation", async () => {
    const created = await fresh("create-switch-race");
    const targetOrgId = newId("organization");
    await database.db.transaction(async (tx) => {
      await tx.insert(organizations).values({ id: targetOrgId, name: "Existing Switch Target", slug: `switch-${targetOrgId.slice(-12)}` });
      await tx.insert(organizationMemberships).values({ orgId: targetOrgId, userId: created.body.user.id, role: "admin" });
    });

    const results = await Promise.allSettled([
      auth.createOrganization(created.principal, "Create Switch Race Candidate", { requestId: "create-switch-create" }),
      auth.switchOrganization(created.principal, { organizationId: targetOrgId }, { requestId: "create-switch-switch" }),
    ]);
    expect(results.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((item) => item.status === "rejected")).toHaveLength(1);
    expect(await activeSessions(database, created.body.user.id)).toHaveLength(1);

    const createWon = results[0]!.status === "fulfilled";
    expect(await countNamedOrganizations(database, "Create Switch Race Candidate")).toBe(createWon ? 1 : 0);
  });

  it("rolls back organization, membership, successor, revocation and audit if response-context assembly fails", async () => {
    const created = await fresh("context-fault");
    const beforeAudit = await database.db.select({ id: auditEvents.id }).from(auditEvents);
    const service = auth as any;
    const original = service.listOrganizationMemberships;
    service.listOrganizationMemberships = async () => { throw new Error("fault-injected create organization context failure"); };
    try {
      await expect(auth.createOrganization(created.principal, "Context Fault Workspace", { requestId: "context-fault" })).rejects.toThrow("fault-injected");
    } finally {
      service.listOrganizationMemberships = original;
    }

    expect(await countNamedOrganizations(database, "Context Fault Workspace")).toBe(0);
    const old = await database.db.select({ state: sessions.state }).from(sessions).where(eq(sessions.id, created.body.session.id));
    expect(old).toEqual([{ state: "active" }]);
    expect(await database.db.select({ id: auditEvents.id }).from(auditEvents)).toHaveLength(beforeAudit.length);
    expect((await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/dashboard/v1/auth/session", headers: { cookie: created.cookie } })).statusCode).toBe(200);
  });

  it("rolls back the whole transaction if audit persistence fails", async () => {
    const created = await fresh("audit-fault");
    await database.db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION reject_phase1a_org_create_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'organization.created' AND NEW.metadata->>'name' = 'Audit Fault Workspace' THEN
          RAISE EXCEPTION 'fault injected audit write failure' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER reject_phase1a_org_create_audit_trigger
      BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_phase1a_org_create_audit();
    `));
    try {
      await expect(auth.createOrganization(created.principal, "Audit Fault Workspace", { requestId: "audit-fault" })).rejects.toBeDefined();
    } finally {
      await database.db.execute(sql.raw("DROP TRIGGER IF EXISTS reject_phase1a_org_create_audit_trigger ON audit_events; DROP FUNCTION IF EXISTS reject_phase1a_org_create_audit();"));
    }

    expect(await countNamedOrganizations(database, "Audit Fault Workspace")).toBe(0);
    const old = await database.db.select({ state: sessions.state }).from(sessions).where(eq(sessions.id, created.body.session.id));
    expect(old).toEqual([{ state: "active" }]);
  });

  it("cannot reuse another user's session identity or cross-wire session/membership ownership", async () => {
    const first = await fresh("owner-a");
    const second = await fresh("owner-b");
    const forged: Principal = { ...second.principal, sessionId: first.body.session.id, orgId: first.body.organization.id };

    await expect(auth.createOrganization(forged, "Cross Wired Workspace", {})).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHENTICATED" });
    expect(await countNamedOrganizations(database, "Cross Wired Workspace")).toBe(0);

    await expect(database.db.update(sessions).set({ orgId: second.body.organization.id }).where(eq(sessions.id, first.body.session.id)))
      .rejects.toSatisfy((error: any) => error.code === "23514" || error.cause?.code === "23514");
  });

  it("enforces session identity/lifetime immutability, monotonic activity, and terminal revocation in PostgreSQL", async () => {
    const created = await fresh("session-lifecycle");
    const [row] = await database.db.select().from(sessions).where(eq(sessions.id, created.body.session.id)).limit(1);
    expect(row).toBeTruthy();

    await expect(database.db.update(sessions).set({ tokenHash: "A".repeat(43) }).where(eq(sessions.id, created.body.session.id)))
      .rejects.toSatisfy((error: any) => error.code === "23514" || error.cause?.code === "23514");
    await expect(database.db.update(sessions).set({ expiresAt: new Date(row!.expiresAt.getTime() + 60_000) }).where(eq(sessions.id, created.body.session.id)))
      .rejects.toSatisfy((error: any) => error.code === "23514" || error.cause?.code === "23514");
    await expect(database.db.update(sessions).set({ lastSeenAt: new Date(row!.lastSeenAt.getTime() - 1) }).where(eq(sessions.id, created.body.session.id)))
      .rejects.toSatisfy((error: any) => error.code === "23514" || error.cause?.code === "23514");

    const revokedAt = new Date(Math.max(Date.now(), row!.createdAt.getTime()));
    await database.db.update(sessions).set({ state: "revoked", revokedAt, revokedReason: "logout", updatedAt: revokedAt })
      .where(eq(sessions.id, created.body.session.id));
    await expect(database.db.update(sessions).set({ state: "active", revokedAt: null, revokedReason: null }).where(eq(sessions.id, created.body.session.id)))
      .rejects.toSatisfy((error: any) => error.code === "23514" || error.cause?.code === "23514");
  });

  it("does not let a stale expiry observation revoke a session whose activity was refreshed before the update", async () => {
    const created = await fresh("stale-expiry-revocation");
    const now = Date.now();
    await replaceSessionTimesForFixture(database, created.body.session.id, {
      createdAt: new Date(now - 8 * 86_400_000),
      lastSeenAt: new Date(now - 7 * 86_400_000),
    });
    await database.db.update(sessions).set({ lastSeenAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
      .where(eq(sessions.id, created.body.session.id));

    await (auth as any).revokeExpiredSessionById(created.body.session.id, "idle_expired");
    const [row] = await database.db.select({ state: sessions.state }).from(sessions).where(eq(sessions.id, created.body.session.id));
    expect(row?.state).toBe("active");
  });

  it("derives tenancy exclusively from the authenticated session and rejects caller-supplied identities", async () => {
    const created = await fresh("strict-input");
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/auth/create-organization",
      headers: { cookie: created.cookie },
      payload: { name: "Strict Input Workspace", orgId: "org_attacker", userId: "usr_attacker" },
    });
    expect(response.statusCode).toBe(422);
    expect(await countNamedOrganizations(database, "Strict Input Workspace")).toBe(0);
  });

  it("never exposes or persists the raw session token in JSON, audits, outbox payloads, or errors", async () => {
    const created = await fresh("token-hygiene");
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/auth/create-organization",
      headers: { cookie: created.cookie },
      payload: { name: "Token Hygiene Workspace" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body.includes(created.rawToken)).toBe(false);

    const persisted = await database.db.execute(sql`
      SELECT
        EXISTS (SELECT 1 FROM audit_events WHERE metadata::text LIKE ${`%${created.rawToken}%`}) AS audit_leak,
        EXISTS (SELECT 1 FROM outbox_events WHERE payload::text LIKE ${`%${created.rawToken}%`}) AS outbox_leak
    `);
    expect((persisted as any)[0]).toMatchObject({ audit_leak: false, outbox_leak: false });

    const invalid = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/auth/create-organization",
      headers: { cookie: created.cookie },
      payload: { name: "Second Attempt With Old Cookie" },
    });
    expect(invalid.statusCode).toBe(401);
    expect(invalid.body.includes(created.rawToken)).toBe(false);
  });
});
