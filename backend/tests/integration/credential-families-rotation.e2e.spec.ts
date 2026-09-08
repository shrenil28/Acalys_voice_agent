import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { CredentialService } from "../../src/modules/credentials/credential.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Typed credential families, kinds and rotation against a real backend and a real PostgreSQL.
 *
 * Migration 0031 moved the requirement "this credential has a token endpoint" from a column
 * to the kind, and made a credential's family and provider identity a database fact rather
 * than an application convention. Constraints and triggers only matter if something actually
 * attempts to violate them, so a large part of this file writes directly to PostgreSQL,
 * bypassing every service, Zod schema and guard. SQLite could not host any of it: the
 * behaviour under test is CHECK evaluation, a catalogue-lookup trigger, row locking and
 * READ COMMITTED re-evaluation.
 */

const PASSWORD = "correct-horse-battery-staple";

let app: NestFastifyApplication;
let sql: ReturnType<typeof postgres>;
let cookie: string;
let orgId: string;
let userId: string;

function inject(options: any) {
  return app.getHttpAdapter().getInstance().inject(options);
}

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

async function signup(email: string, organizationName: string) {
  const response = await inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email, password: PASSWORD, organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

async function createCredential(payload: Record<string, unknown>, as: string = cookie) {
  return inject({ method: "POST", url: "/dashboard/v1/credentials", headers: { cookie: as }, payload });
}

const oauth2Payload = (name: string, clientSecret = "oauth-secret-value") => ({
  name,
  tokenUrl: "https://identity.example.com/oauth/token",
  clientId: "client-abc",
  clientSecret,
  scope: "calls.read",
});

/**
 * The stored secret material, so a test can prove a rotation actually replaced ciphertext
 * rather than only moving a timestamp.
 */
async function secretColumns(id: string) {
  const rows = await sql<{
    client_secret_ciphertext: string;
    client_secret_iv: string;
    client_secret_tag: string;
    secret_rotated_at: Date;
    token_url: string | null;
    client_id: string | null;
    scope: string | null;
    family: string;
    provider_key: string;
    kind: string;
  }[]>`
    SELECT client_secret_ciphertext, client_secret_iv, client_secret_tag, secret_rotated_at,
           token_url, client_id, scope, family, provider_key, kind
    FROM organization_credentials WHERE id = ${id}
  `;
  return rows[0]!;
}

/** Insert a row straight into PostgreSQL, so only the database's own rules apply. */
function rawInsert(overrides: Record<string, unknown>) {
  const row = {
    id: `cred_raw_${Math.random().toString(36).slice(2, 12)}`,
    org_id: orgId,
    created_by_user_id: userId,
    name: `Raw ${Math.random().toString(36).slice(2, 10)}`,
    normalized_name: `raw ${Math.random().toString(36).slice(2, 10)}`,
    family: "server_auth",
    provider_key: "custom-http",
    kind: "oauth2",
    encryption_enabled: false,
    token_url: "https://identity.example.com/oauth/token",
    client_id: "client-abc",
    scope: "",
    client_secret_ciphertext: "Y2lwaGVy",
    client_secret_iv: "aXY=",
    client_secret_tag: "dGFn",
    key_version: 1,
    ...overrides,
  };
  return sql`INSERT INTO organization_credentials ${sql(row as any)}`;
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  sql = postgres(url, { max: 8, prepare: false });

  const owner = await signup("credential-kinds@example.com", "Credential Kinds Org");
  cookie = owner.cookie;
  orgId = owner.body.organization.id;
  userId = owner.body.user.id;
});

afterAll(async () => {
  await sql?.end({ timeout: 5 });
  await app?.close();
});

describe.sequential("credential families, kinds and rotation", () => {
  it("stores an HMAC credential with no OAuth2 configuration and no readable secret", async () => {
    const signingSecret = "hmac-signing-secret-never-returned";
    const response = await createCredential({ kind: "hmac", name: "Signing Key", signingSecret });
    expect(response.statusCode).toBe(201);
    const created = json<any>(response);

    expect(created.kind).toBe("hmac");
    expect(created.family).toBe("server_auth");
    expect(created.providerKey).toBe("custom-http");
    expect(created.capabilities).toEqual(["runtime_server_auth", "tool_auth"]);
    expect(created.hasClientSecret).toBe(true);
    // Null rather than "": an empty string would read as configured-with-nothing.
    expect(created.tokenUrl).toBeNull();
    expect(created.clientId).toBeNull();
    expect(created.scope).toBeNull();
    // No label under which the secret could have come back.
    for (const field of ["signingSecret", "clientSecret", "token", "secret"]) {
      expect(created[field]).toBeUndefined();
    }

    const stored = await secretColumns(created.id);
    expect(stored.kind).toBe("hmac");
    expect(stored.token_url).toBeNull();
    expect(stored.client_id).toBeNull();
    expect(stored.scope).toBeNull();
    expect(stored.client_secret_ciphertext).not.toContain(signingSecret);

    const leaked = await sql<{ audit_text: string; outbox_text: string }[]>`
      SELECT
        COALESCE((SELECT string_agg(metadata::text, ' ') FROM audit_events WHERE resource_id = ${created.id}), '') AS audit_text,
        COALESCE((SELECT string_agg(payload::text, ' ') FROM outbox_events WHERE aggregate_id = ${created.id}), '') AS outbox_text
    `;
    expect(leaked[0]?.audit_text).not.toContain(signingSecret);
    expect(leaked[0]?.outbox_text).not.toContain(signingSecret);
    // The audit row still records what happened, so redaction has not silently emptied it.
    expect(leaked[0]?.audit_text).toContain("hmac");
  });

  it("stores a Bearer credential the same way, under its own field label", async () => {
    const token = "bearer-token-never-returned";
    const response = await createCredential({ kind: "bearer", name: "Bearer Token", token });
    expect(response.statusCode).toBe(201);
    const created = json<any>(response);
    expect(created.kind).toBe("bearer");
    expect(created.tokenUrl).toBeNull();
    expect(created.token).toBeUndefined();

    const stored = await secretColumns(created.id);
    expect(stored.client_secret_ciphertext).not.toContain(token);
    expect(stored.token_url).toBeNull();
  });

  it("rejects a request that mixes one kind's fields into another", async () => {
    // An HMAC credential has no token endpoint. Accepting one and ignoring it would store a
    // credential whose configuration silently disagrees with what the caller sent.
    const hmacWithOauthFields = await createCredential({
      kind: "hmac", name: "Confused", signingSecret: "s", tokenUrl: "https://identity.example.com/oauth/token",
    });
    expect(hmacWithOauthFields.statusCode).toBe(422);

    const oauthWithHmacSecret = await createCredential({
      kind: "oauth2", name: "Confused Two", tokenUrl: "https://identity.example.com/oauth/token",
      clientId: "c", signingSecret: "s",
    });
    expect(oauthWithHmacSecret.statusCode).toBe(422);

    const unknownKind = await createCredential({ kind: "basic", name: "Unknown", token: "t" });
    expect(unknownKind.statusCode).toBe(422);

    // A caller must not be able to hand itself a family, provider or capability.
    const selfDeclared = await createCredential({
      kind: "bearer", name: "Self Declared", token: "t",
      family: "provider", providerKey: "openai", capabilities: ["provider_model"],
    });
    expect(selfDeclared.statusCode).toBe(422);
  });

  it("keeps omitting kind meaning oauth2, so callers written before kinds existed still work", async () => {
    const response = await createCredential(oauth2Payload("Legacy Shape"));
    expect(response.statusCode).toBe(201);
    const created = json<any>(response);
    expect(created.kind).toBe("oauth2");
    expect(created.tokenUrl).toBe("https://identity.example.com/oauth/token");
  });

  it("replaces only secret material on rotation, keeping the credential's identity", async () => {
    const created = json<any>(await createCredential(oauth2Payload("Rotatable", "first-secret")));
    const before = await secretColumns(created.id);

    const rotated = await inject({
      method: "POST",
      url: `/dashboard/v1/credentials/${created.id}/rotate`,
      headers: { cookie },
      payload: { secret: "second-secret" },
    });
    expect(rotated.statusCode).toBe(200);
    expect(rotated.headers["cache-control"]).toBe("no-store");
    const body = json<any>(rotated);

    // Identity survives, so nothing referencing this credential needs re-pointing.
    expect(body.id).toBe(created.id);
    expect(body.name).toBe(created.name);
    expect(body.kind).toBe(created.kind);
    expect(body.createdAt).toBe(created.createdAt);
    expect(body.tokenUrl).toBe(created.tokenUrl);
    expect(body.clientId).toBe(created.clientId);
    expect(body.secret).toBeUndefined();
    expect(body.clientSecret).toBeUndefined();

    const after = await secretColumns(created.id);
    expect(after.client_secret_ciphertext).not.toBe(before.client_secret_ciphertext);
    expect(after.secret_rotated_at.getTime()).toBeGreaterThan(before.secret_rotated_at.getTime());
    // The replacement is what the execution boundary now resolves, and the old secret is gone.
    const resolved = await app.get(CredentialService).resolveClientSecret(orgId, created.id);
    expect(resolved.clientSecret).toBe("second-secret");

    const auditRows = await sql<{ action: string; metadata: unknown }[]>`
      SELECT action, metadata FROM audit_events WHERE resource_id = ${created.id} AND action = 'credential.rotated'
    `;
    expect(auditRows).toHaveLength(1);
    expect(JSON.stringify(auditRows[0]?.metadata)).not.toContain("second-secret");
    expect(JSON.stringify(auditRows[0]?.metadata)).not.toContain("first-secret");
  });

  it("stamps a rotation from the database clock, not the API process's", async () => {
    // `secret_rotated_at` is written at creation by a column DEFAULT of now(). If a rotation
    // were stamped from a second clock, the two writes would be ordered by whichever machine
    // was ahead, and the column could report a rotation as happening BEFORE the creation it
    // follows. Bounding the value by readings taken from PostgreSQL itself is what pins where
    // the timestamp came from.
    const created = json<any>(await createCredential(oauth2Payload("Database Clock", "before")));

    const [before] = await sql<{ at: Date }[]>`SELECT now() AS at`;
    const response = await inject({
      method: "POST",
      url: `/dashboard/v1/credentials/${created.id}/rotate`,
      headers: { cookie },
      payload: { secret: "after" },
    });
    expect(response.statusCode).toBe(200);
    const [after] = await sql<{ at: Date }[]>`SELECT now() AS at`;

    const stored = await secretColumns(created.id);
    expect(stored.secret_rotated_at.getTime()).toBeGreaterThanOrEqual(before!.at.getTime());
    expect(stored.secret_rotated_at.getTime()).toBeLessThanOrEqual(after!.at.getTime());

    // The user-visible invariant this protects: a credential's rotation never predates it.
    const [row] = await sql<{ created_at: Date; updated_at: Date }[]>`
      SELECT created_at, updated_at FROM organization_credentials WHERE id = ${created.id}
    `;
    expect(stored.secret_rotated_at.getTime()).toBeGreaterThan(row!.created_at.getTime());
    expect(row!.updated_at.getTime()).toBeGreaterThanOrEqual(before!.at.getTime());
  });

  it("does not let one organization rotate another's credential, or reveal that it exists", async () => {
    const victim = json<any>(await createCredential(oauth2Payload("Victim Credential", "victim-secret")));
    const other = await signup("credential-kinds-other@example.com", "Other Kinds Org");

    const cross = await inject({
      method: "POST",
      url: `/dashboard/v1/credentials/${victim.id}/rotate`,
      headers: { cookie: other.cookie },
      payload: { secret: "attacker-secret" },
    });
    // 404 rather than 403: a 403 would confirm the id exists in some other organization.
    expect(cross.statusCode).toBe(404);

    const missing = await inject({
      method: "POST",
      url: "/dashboard/v1/credentials/cred_does_not_exist/rotate",
      headers: { cookie: other.cookie },
      payload: { secret: "attacker-secret" },
    });
    expect(missing.statusCode).toBe(404);
    // Indistinguishable responses, so the pair cannot be used as an existence oracle.
    expect(json<any>(cross).error?.code).toBe(json<any>(missing).error?.code);

    // The victim's secret is untouched.
    const resolved = await app.get(CredentialService).resolveClientSecret(orgId, victim.id);
    expect(resolved.clientSecret).toBe("victim-secret");
  });

  it("requires credential:write to rotate, not merely credential:read", async () => {
    const target = json<any>(await createCredential(oauth2Payload("RBAC Target", "rbac-secret")));
    const viewer = await signup("credential-kinds-viewer@example.com", "Viewer Kinds Org");
    await sql`
      INSERT INTO organization_memberships (org_id, user_id, role, created_at, updated_at)
      VALUES (${orgId}, ${viewer.body.user.id}, 'viewer', now(), now())
    `;
    const login = await inject({
      method: "POST", url: "/dashboard/v1/auth/login",
      payload: { email: "credential-kinds-viewer@example.com", password: PASSWORD },
    });
    const switched = await inject({
      method: "POST", url: "/dashboard/v1/auth/switch-organization",
      headers: { cookie: sessionCookie(login.headers["set-cookie"]) },
      payload: { organizationId: orgId },
    });
    expect(switched.statusCode).toBe(200);
    const viewerCookie = sessionCookie(switched.headers["set-cookie"]) ?? sessionCookie(login.headers["set-cookie"]);

    const denied = await inject({
      method: "POST", url: `/dashboard/v1/credentials/${target.id}/rotate`,
      headers: { cookie: viewerCookie }, payload: { secret: "viewer-attempt" },
    });
    expect(denied.statusCode).toBe(403);
    const resolved = await app.get(CredentialService).resolveClientSecret(orgId, target.id);
    expect(resolved.clientSecret).toBe("rbac-secret");
  });

  it("answers capability eligibility from indexed columns, and rejects an unknown capability", async () => {
    const eligible = await inject({
      method: "GET", url: "/dashboard/v1/credentials?capability=runtime_server_auth", headers: { cookie },
    });
    expect(eligible.statusCode).toBe(200);
    const rows = json<any[]>(eligible);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.family === "server_auth")).toBe(true);
    expect(rows.every((row) => row.capabilities.includes("runtime_server_auth"))).toBe(true);

    // Returning server_auth rows for a provider capability would offer a customer's webhook
    // signing secret as a model provider key. The organization holds only server-auth
    // credentials at this point, so the honest answer is an empty list.
    const providerCapability = await inject({
      method: "GET", url: "/dashboard/v1/credentials?capability=provider_model", headers: { cookie },
    });
    expect(providerCapability.statusCode).toBe(200);
    expect(json<any[]>(providerCapability)).toEqual([]);

    const unknown = await inject({
      method: "GET", url: "/dashboard/v1/credentials?capability=anything", headers: { cookie },
    });
    // Rejected rather than ignored: ignoring it would return the full list to a caller that
    // explicitly asked to be restricted.
    expect(unknown.statusCode).toBe(422);
  });

  it("never offers or accepts a provider credential where a customer-server credential is required", async () => {
    // A provider that genuinely accepts credentials, so this credential carries REAL provider
    // capabilities. That is the sharper version of this test: the point is not that a provider
    // credential is inert, but that a fully capable one still cannot reach a customer-server
    // surface. Written by direct SQL so no service, schema or guard is between it and the row.
    const [provider] = await sql<{ provider_key: string }[]>`
      SELECT provider_key FROM provider_catalog_entries WHERE accepts_credential ORDER BY provider_key LIMIT 1
    `;
    expect(provider?.provider_key).toBeTruthy();

    const providerCredentialId = `cred_prov_${Math.random().toString(36).slice(2, 10)}`;
    await rawInsert({
      id: providerCredentialId,
      name: "Direct SQL Provider Key",
      normalized_name: "direct sql provider key",
      family: "provider",
      provider_key: provider!.provider_key,
      kind: "api_key",
      token_url: null,
      client_id: null,
      scope: null,
    });

    // It exists and belongs to the organization, so this is eligibility and not ownership.
    const listed = json<any[]>(await inject({ method: "GET", url: "/dashboard/v1/credentials", headers: { cookie } }));
    expect(listed.some((row) => row.id === providerCredentialId)).toBe(true);
    const listedProvider = listed.find((row) => row.id === providerCredentialId);
    // It carries provider capabilities...
    expect(listedProvider?.capabilities.length).toBeGreaterThan(0);
    // ...and never a customer-server one, whatever else it can do.
    expect(listedProvider?.capabilities).not.toContain("runtime_server_auth");
    expect(listedProvider?.capabilities).not.toContain("tool_auth");

    const eligible = json<any[]>(await inject({
      method: "GET", url: "/dashboard/v1/credentials?capability=runtime_server_auth", headers: { cookie },
    }));
    expect(eligible.some((row) => row.id === providerCredentialId)).toBe(false);

    // The picker is advisory; the attachment boundary is what decides.
    const assistant = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Eligibility Assistant" },
    }));
    const attach = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
      payload: { runtimeServer: { url: "https://runtime.example.com/hooks", credentialId: providerCredentialId } },
    });
    expect(attach.statusCode).toBe(422);

    const reread = json<any>(await inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
    }));
    expect(reread.runtimeServer.credentialId).toBeNull();
  });

  describe("direct-SQL tampering against migration 0031", () => {
    it("refuses a provider credential wearing the reserved custom-http identity", async () => {
      // This is the precise confusion the migration exists to make impossible: such a row
      // would pass the family filter and be offered as a customer-server credential.
      await expect(rawInsert({ family: "provider", provider_key: "custom-http" }))
        .rejects.toMatchObject({ code: "23514" });
    });

    it("refuses a server-auth credential claiming a real provider", async () => {
      await expect(rawInsert({ family: "server_auth", provider_key: "openai" }))
        .rejects.toMatchObject({ code: "23514" });
    });

    it("refuses an unknown family or kind", async () => {
      await expect(rawInsert({ family: "superuser", provider_key: "openai" }))
        .rejects.toMatchObject({ code: "23514" });
      await expect(rawInsert({ kind: "basic" })).rejects.toMatchObject({ code: "23514" });
    });

    it("refuses a provider credential naming a provider the catalogue does not know", async () => {
      // Enforced by a trigger rather than a CHECK, because a CHECK may not query another table.
      await expect(rawInsert({
        family: "provider", provider_key: "not-a-real-provider", kind: "bearer",
        token_url: null, client_id: null, scope: null,
      })).rejects.toMatchObject({ code: "23514" });
    });

    it("keeps OAuth2 configuration required for OAuth2 and absent for the other kinds", async () => {
      // Nullability moved from the column to the kind, so relaxing it must not have made an
      // OAuth2 row storable without the endpoint it needs.
      await expect(rawInsert({ kind: "oauth2", token_url: null })).rejects.toMatchObject({ code: "23514" });
      await expect(rawInsert({ kind: "oauth2", client_id: null })).rejects.toMatchObject({ code: "23514" });
      await expect(rawInsert({ kind: "oauth2", scope: null })).rejects.toMatchObject({ code: "23514" });
      await expect(rawInsert({ kind: "oauth2", token_url: "   " })).rejects.toMatchObject({ code: "23514" });

      // An HMAC or Bearer row must have them absent rather than blank.
      await expect(rawInsert({ kind: "hmac", token_url: null, client_id: null, scope: "" }))
        .rejects.toMatchObject({ code: "23514" });
      await expect(rawInsert({ kind: "bearer", token_url: "https://identity.example.com/oauth/token", client_id: null, scope: null }))
        .rejects.toMatchObject({ code: "23514" });
    });

    it("refuses to re-parent an existing credential into another family by UPDATE", async () => {
      const created = json<any>(await createCredential({ kind: "bearer", name: "Update Target", token: "t" }));
      // The trigger fires on UPDATE OF family, provider_key too, not only on INSERT.
      await expect(sql`UPDATE organization_credentials SET family = 'provider' WHERE id = ${created.id}`)
        .rejects.toMatchObject({ code: "23514" });
      await expect(sql`
        UPDATE organization_credentials SET family = 'provider', provider_key = 'not-a-real-provider' WHERE id = ${created.id}
      `).rejects.toMatchObject({ code: "23514" });

      const stored = await secretColumns(created.id);
      expect(stored.family).toBe("server_auth");
      expect(stored.provider_key).toBe("custom-http");
    });
  });

  describe("concurrency", () => {
    it("serializes concurrent rotations rather than interleaving one encryption's parts with another's", async () => {
      const created = json<any>(await createCredential(oauth2Payload("Concurrent Rotations", "initial")));
      const secrets = Array.from({ length: 8 }, (_, index) => `concurrent-secret-${index}`);

      const responses = await Promise.all(secrets.map((secret) => inject({
        method: "POST", url: `/dashboard/v1/credentials/${created.id}/rotate`,
        headers: { cookie }, payload: { secret },
      })));
      expect(responses.every((response) => response.statusCode === 200)).toBe(true);

      // The real risk is not staleness but corruption: ciphertext from one encryption stored
      // beside another's IV or tag is undecryptable, not merely out of date.
      const resolved = await app.get(CredentialService).resolveClientSecret(orgId, created.id);
      expect(secrets).toContain(resolved.clientSecret);
    });

    it("makes rotate-versus-delete deterministic instead of writing a secret onto a deleted row", async () => {
      const created = json<any>(await createCredential(oauth2Payload("Rotate Versus Delete", "before-race")));
      const before = await secretColumns(created.id);

      const [rotate, remove] = await Promise.all([
        inject({
          method: "POST", url: `/dashboard/v1/credentials/${created.id}/rotate`,
          headers: { cookie }, payload: { secret: "raced-secret" },
        }),
        inject({ method: "DELETE", url: `/dashboard/v1/credentials/${created.id}`, headers: { cookie } }),
      ]);

      // Deletion always wins the row in the end; rotation either committed first or observed
      // the committed deletion. What must never happen is a rotation reporting success
      // against a row that is already gone.
      expect(remove.statusCode).toBe(204);
      expect([200, 404]).toContain(rotate.statusCode);

      const after = await secretColumns(created.id);
      if (rotate.statusCode === 404) {
        expect(after.client_secret_ciphertext).toBe(before.client_secret_ciphertext);
        expect(after.secret_rotated_at.getTime()).toBe(before.secret_rotated_at.getTime());
      } else {
        expect(after.client_secret_ciphertext).not.toBe(before.client_secret_ciphertext);
      }

      const [row] = await sql<{ deleted_at: Date | null }[]>`
        SELECT deleted_at FROM organization_credentials WHERE id = ${created.id}
      `;
      expect(row?.deleted_at).not.toBeNull();
      // A deleted credential is not resolvable at the execution boundary afterwards.
      await expect(app.get(CredentialService).resolveClientSecret(orgId, created.id))
        .rejects.toMatchObject({ statusCode: 404 });
    });
  });
});
