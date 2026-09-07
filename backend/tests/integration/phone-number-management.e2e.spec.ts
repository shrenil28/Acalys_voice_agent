import type { InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

let app: NestFastifyApplication;
let db: ReturnType<typeof postgres>;
let cookie: string;
let otherCookie: string;
let orgId: string;
const endpoint = "/dashboard/v1/phone-numbers";
const secret = "provider-token-never-returned";
const body = (number: string) => ({ provider: "twilio", number, label: "Support", accountSid: `AC${"a".repeat(32)}`, authToken: secret });
function request(method: InjectOptions["method"], url: string, payload?: InjectOptions["payload"], headers: Record<string, string> = {}) {
  return app.getHttpAdapter().getInstance().inject({ method, url, payload, headers: { ...(cookie ? { cookie } : {}), ...headers } });
}
async function register(number: string, key = crypto.randomUUID()) {
  const response = await request("POST", endpoint, body(number), { "idempotency-key": key });
  expect(response.statusCode, response.body).toBe(201);
  return response;
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  db = postgres(process.env.DATABASE_URL!, { max: 5, prepare: false });
  for (const index of [1, 2]) {
    const response = await request("POST", "/dashboard/v1/auth/signup", {
      email: `phone-${index}@example.test`, password: "correct-horse-battery-staple", organizationName: `Phone Org ${index}`,
    });
    expect(response.statusCode, response.body).toBe(201);
    if (index === 1) { cookie = sessionCookie(response.headers["set-cookie"]); orgId = response.json().organization.id; }
    else otherCookie = sessionCookie(response.headers["set-cookie"]);
  }
});
afterAll(async () => { await app?.close(); await db?.end({ timeout: 5 }); });

describe("Phone number management with PostgreSQL", () => {
  it("persists a safe registration, encrypted credential and one durable event", async () => {
    const response = await register("+14155550101");
    const row = response.json();
    expect(row).toMatchObject({ status: "requires_setup", hasProviderCredentials: true, revision: 1 });
    expect(response.body).not.toContain(secret);
    const [stored] = await db`SELECT * FROM phone_numbers WHERE id = ${row.id}`;
    expect(stored!.provider_secret_ciphertext).toBeTruthy();
    expect(JSON.stringify(stored)).not.toContain(secret);
    const events = await db`SELECT * FROM outbox_events WHERE aggregate_id = ${row.id}`;
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect((await request("GET", `${endpoint}/${row.id}`)).json()).toEqual(row);
  });

  it("serializes simultaneous idempotent requests and rejects payload drift", async () => {
    const key = crypto.randomUUID();
    const results = await Promise.all(Array.from({ length: 6 }, () => request("POST", endpoint, body("+14155550102"), { "idempotency-key": key })));
    expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201, 201, 201, 201]);
    expect(new Set(results.map((r) => r.json().id)).size).toBe(1);
    const changed = await request("POST", endpoint, { ...body("+14155550102"), authToken: "different-secret" }, { "idempotency-key": key });
    expect(changed.statusCode).toBe(409);
    const [count] = await db`SELECT count(*)::int AS n FROM phone_numbers WHERE org_id = ${orgId} AND number = '+14155550102'`;
    expect(count!.n).toBe(1);
  });

  it("enforces uniqueness across independent requests", async () => {
    const results = await Promise.all(Array.from({ length: 2 }, () => request("POST", endpoint, body("+14155550103"), { "idempotency-key": crypto.randomUUID() })));
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  });

  it("hides foreign identifiers identically to missing identifiers", async () => {
    const created = await register("+14155550104");
    const id = created.json().id;
    for (const method of ["GET", "PATCH", "DELETE"] as const) {
      const payload = method === "PATCH" ? { label: "Foreign edit" } : undefined;
      const headers = { cookie: otherCookie, "if-match": '"1"' };
      const foreign = await request(method, `${endpoint}/${id}`, payload, headers);
      const absent = await request(method, `${endpoint}/pn_missing`, payload, headers);
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json().error.code).toBe(absent.json().error.code);
    }
  });

  it("rejects missing revisions and allows only one racing writer", async () => {
    const created = await register("+14155550105");
    const url = `${endpoint}/${created.json().id}`;
    expect((await request("PATCH", url, { label: "No precondition" })).statusCode).toBe(428);
    const results = await Promise.all(["One", "Two"].map((label) => request("PATCH", url, { label }, { "if-match": '"1"' })));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 412]);
    expect((await request("GET", url)).json().revision).toBe(2);
  });

  it("soft-deletes history, erases credentials and never resurrects on replay", async () => {
    const key = crypto.randomUUID();
    const created = await register("+14155550106", key);
    const id = created.json().id;
    expect((await request("DELETE", `${endpoint}/${id}`, undefined, { "if-match": '"1"' })).statusCode).toBe(204);
    expect((await request("GET", `${endpoint}/${id}`)).statusCode).toBe(404);
    const [row] = await db`SELECT * FROM phone_numbers WHERE id = ${id}`;
    expect(row!.deleted_at).not.toBeNull();
    expect(row!.provider_secret_ciphertext).toBeNull();
    const replay = await register("+14155550106", key);
    expect(replay.json()).toEqual(created.json());
    expect((await request("GET", `${endpoint}/${id}`)).statusCode).toBe(404);
    await expect(db`UPDATE phone_numbers SET deleted_at = NULL, revision = revision + 1 WHERE id = ${id}`).rejects.toMatchObject({ code: "23514" });
  });

  it("database rejects incomplete encryption, spoofed activation and identity edits", async () => {
    const created = await register("+14155550107");
    const id = created.json().id;
    await expect(db`UPDATE phone_numbers SET provider_secret_key_version = NULL WHERE id = ${id}`).rejects.toMatchObject({ code: "23514" });
    await expect(db`UPDATE phone_numbers SET registration_status = 'legacy' WHERE id = ${id}`).rejects.toMatchObject({ code: "23514" });
    await expect(db`UPDATE phone_numbers SET number = '+14155550999' WHERE id = ${id}`).rejects.toMatchObject({ code: "23514" });
    await expect(db`UPDATE phone_numbers SET name = 'Bypass revision' WHERE id = ${id}`).rejects.toMatchObject({ code: "23514" });
  });

  it("denies registration after the session's membership loses write access", async () => {
    const me = (await request("GET", "/dashboard/v1/auth/session")).json();
    await db`UPDATE organization_memberships SET role = 'viewer' WHERE org_id = ${orgId} AND user_id = ${me.user.id}`;
    try {
      const denied = await request("POST", endpoint, body("+14155550108"), { "idempotency-key": crypto.randomUUID() });
      expect(denied.statusCode).toBe(403);
      expect((await request("GET", endpoint)).statusCode).toBe(200);
    } finally {
      await db`UPDATE organization_memberships SET role = 'owner' WHERE org_id = ${orgId} AND user_id = ${me.user.id}`;
    }
  });
});
