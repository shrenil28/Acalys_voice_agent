import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { CredentialService } from "../../src/modules/credentials/credential.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

async function signup(app: NestFastifyApplication, email: string, organizationName: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

const credentialPayload = (name = "CRM OAuth", secret = "client-secret-never-return") => ({
  name,
  tokenUrl: "https://identity.example.com/oauth/token?tenant=customer-a",
  clientId: "crm-client-123",
  clientSecret: secret,
  scope: "contacts.read contacts.write",
});

describe.sequential("organization credentials + provider catalogue", () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  it("encrypts client secrets at rest and never returns them from create/list", async () => {
    const owner = await signup(app, "cred-owner@example.com", "Credential Org");
    const secret = "this-must-never-round-trip";
    const createdResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/credentials",
      headers: { cookie: owner.cookie },
      payload: credentialPayload("Primary OAuth", secret),
    });
    expect(createdResponse.statusCode).toBe(201);
    const created = json<any>(createdResponse);
    expect(created.id).toMatch(/^cred_/);
    expect(created.hasClientSecret).toBe(true);
    expect(created.clientSecret).toBeUndefined();

    const listResponse = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/credentials", headers: { cookie: owner.cookie },
    });
    expect(listResponse.statusCode).toBe(200);
    const listed = json<any[]>(listResponse);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.clientSecret).toBeUndefined();

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const rows = await sql<{ client_secret_ciphertext: string; client_secret_iv: string; client_secret_tag: string }[]>`
        SELECT client_secret_ciphertext, client_secret_iv, client_secret_tag
        FROM organization_credentials
        WHERE id = ${created.id}
      `;
      expect(rows[0]?.client_secret_ciphertext).toBeTruthy();
      expect(rows[0]?.client_secret_ciphertext).not.toBe(secret);
      expect(rows[0]?.client_secret_iv).toBeTruthy();
      expect(rows[0]?.client_secret_tag).toBeTruthy();

      const leaked = await sql<{ audit_text: string; outbox_text: string }[]>`
        SELECT
          COALESCE((SELECT string_agg(metadata::text, ' ') FROM audit_events WHERE resource_id = ${created.id}), '') AS audit_text,
          COALESCE((SELECT string_agg(payload::text, ' ') FROM outbox_events WHERE aggregate_id = ${created.id}), '') AS outbox_text
      `;
      expect(leaked[0]?.audit_text).not.toContain(secret);
      expect(leaked[0]?.outbox_text).not.toContain(secret);
    } finally {
      await sql.end({ timeout: 2 });
    }

    const resolved = await app.get(CredentialService).resolveClientSecret(owner.body.organization.id, created.id);
    expect(resolved.clientSecret).toBe(secret);
  });

  it("uses case-insensitive active-name uniqueness, but allows reuse after soft deletion", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "cred-owner@example.com", password: "correct-horse-battery-staple" },
    });
    const cookie = sessionCookie(login.headers["set-cookie"]);

    const first = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie }, payload: credentialPayload(" Billing OAuth "),
    });
    expect(first.statusCode).toBe(201);
    const firstCredential = json<any>(first);

    const duplicate = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie }, payload: credentialPayload("billing oauth"),
    });
    expect(duplicate.statusCode).toBe(409);
    expect(json<any>(duplicate).error.code).toBe("CREDENTIAL_NAME_EXISTS");

    const removed = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/credentials/${firstCredential.id}`, headers: { cookie },
    });
    expect(removed.statusCode).toBe(204);

    const recreated = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie }, payload: credentialPayload("BILLING OAUTH", "new-secret"),
    });
    expect(recreated.statusCode).toBe(201);
    expect(json<any>(recreated).id).not.toBe(firstCredential.id);

    await expect(app.get(CredentialService).resolveClientSecret(json<any>(login).organization.id, firstCredential.id))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it("rejects unsafe OAuth token endpoints before any secret is persisted", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "cred-owner@example.com", password: "correct-horse-battery-staple" },
    });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    for (const tokenUrl of [
      "http://identity.example.com/token",
      "https://user:password@identity.example.com/token",
      "https://identity.example.com/token#fragment",
    ]) {
      const response = await app.getHttpAdapter().getInstance().inject({
        method: "POST",
        url: "/dashboard/v1/credentials",
        headers: { cookie },
        payload: { ...credentialPayload(`Unsafe ${tokenUrl}`), tokenUrl },
      });
      expect(response.statusCode).toBe(422);
    }
  });

  it("enforces tenant isolation for credential identifiers", async () => {
    const ownerB = await signup(app, "cred-owner-b@example.com", "Credential Org B");
    const loginA = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "cred-owner@example.com", password: "correct-horse-battery-staple" },
    });
    const cookieA = sessionCookie(loginA.headers["set-cookie"]);
    const victimResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie: cookieA }, payload: credentialPayload("Tenant A Secret"),
    });
    const victim = json<any>(victimResponse);

    const crossDelete = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/credentials/${victim.id}`, headers: { cookie: ownerB.cookie },
    });
    expect(crossDelete.statusCode).toBe(404);

    await expect(app.get(CredentialService).resolveClientSecret(ownerB.body.organization.id, victim.id))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it("keeps credential administration owner/admin-only while editors can read provider catalogues", async () => {
    const account = await signup(app, "credential-rbac@example.com", "Credential RBAC");
    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      await sql`UPDATE organization_memberships SET role = 'editor' WHERE user_id = ${account.body.user.id}`;
    } finally {
      await sql.end({ timeout: 2 });
    }

    const deniedList = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/dashboard/v1/credentials", headers: { cookie: account.cookie } });
    expect(deniedList.statusCode).toBe(403);
    const deniedCreate = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/credentials", headers: { cookie: account.cookie }, payload: credentialPayload("Forbidden") });
    expect(deniedCreate.statusCode).toBe(403);

    const catalog = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/dashboard/v1/catalog/providers?kind=model", headers: { cookie: account.cookie } });
    expect(catalog.statusCode).toBe(200);
    expect(json<any[]>(catalog).every((item) => item.kind === "model")).toBe(true);
  });

  it("returns only enabled stable provider families and validates kind filters", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "cred-owner@example.com", password: "correct-horse-battery-staple" },
    });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    const response = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/dashboard/v1/catalog/providers", headers: { cookie } });
    expect(response.statusCode).toBe(200);
    const catalog = json<any[]>(response);
    expect(catalog.some((entry) => entry.kind === "transcriber" && entry.key === "deepgram")).toBe(true);
    expect(catalog.some((entry) => entry.kind === "model" && entry.key === "openai")).toBe(true);
    expect(catalog.some((entry) => entry.kind === "voice" && entry.key === "elevenlabs")).toBe(true);
    expect(catalog.some((entry) => entry.kind === "phone" && entry.key === "twilio")).toBe(true);
    expect(catalog.some((entry) => "model" in entry && entry.model === "gpt-4o")).toBe(false);

    const invalid = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/dashboard/v1/catalog/providers?kind=unknown", headers: { cookie } });
    expect(invalid.statusCode).toBe(422);
  });

  it("has a database guard preventing encrypted credentials from being re-parented", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "cred-owner@example.com", password: "correct-horse-battery-staple" },
    });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    const created = json<any>(await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie }, payload: credentialPayload("Immutable Identity"),
    }));

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      await expect(sql`UPDATE organization_credentials SET id = ${`${created.id}_moved`} WHERE id = ${created.id}`)
        .rejects.toMatchObject({ code: "23514" });
    } finally {
      await sql.end({ timeout: 2 });
    }
  });
});
