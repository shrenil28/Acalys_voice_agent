import type { InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { phoneNumberServerHeaderAad } from "../../src/modules/phone-numbers/phone-number-secret.js";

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
    // The credential lives once, on the organization's carrier account, not on the number.
    expect(stored!.provider_secret_ciphertext).toBeNull();
    expect(stored!.telephony_provider_account_id).toBe(row.providerAccountId);
    expect(row.providerAccountId).toMatch(/^telacct_/);
    const [account] = await db`SELECT * FROM telephony_provider_accounts WHERE id = ${row.providerAccountId}`;
    expect(account!.secret_ciphertext).toBeTruthy();
    expect(JSON.stringify(stored)).not.toContain(secret);
    expect(JSON.stringify(account)).not.toContain(secret);
    const events = await db`SELECT * FROM outbox_events WHERE aggregate_id = ${row.id}`;
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect((await request("GET", `${endpoint}/${row.id}`)).json()).toEqual(row);
  });

  it("fails closed when a recognized provider is not offered, storing and echoing no credential", async () => {
    // Every provider the import schema recognises now has an adapter, so "not offered" is the
    // catalogue's decision, the same gate a carrier without an adapter meets.
    await db`UPDATE provider_catalog_entries SET enabled = false WHERE kind = 'phone' AND provider_key = 'vonage'`;
    try {
      const response = await request("POST", endpoint, {
        provider: "vonage",
        number: "+14155550109",
        label: "Unavailable carrier",
        apiKey: "a1b2c3d4",
        apiSecret: "must-never-be-stored-either",
        signatureSecret: "must-never-be-stored-signature",
      }, { "idempotency-key": crypto.randomUUID() });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("PHONE_NUMBER_PROVIDER_UNAVAILABLE");
      expect(await db`SELECT id FROM phone_numbers WHERE number = '+14155550109'`).toHaveLength(0);
      expect(response.body).not.toContain("must-never-be-stored");
    } finally {
      await db`UPDATE provider_catalog_entries SET enabled = true WHERE kind = 'phone' AND provider_key = 'vonage'`;
    }
  });

  it("uses the enabled catalogue row as an API registration gate", async () => {
    await db`UPDATE provider_catalog_entries SET enabled = false WHERE kind = 'phone' AND provider_key = 'twilio'`;
    try {
      const hidden = await request("GET", "/dashboard/v1/catalog/providers?kind=phone");
      expect(hidden.statusCode).toBe(200);
      expect(hidden.json().some((entry: any) => entry.key === "twilio")).toBe(false);

      const response = await request("POST", endpoint, body("+14155550110"), {
        "idempotency-key": crypto.randomUUID(),
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("PHONE_NUMBER_PROVIDER_UNAVAILABLE");
      expect(await db`SELECT id FROM phone_numbers WHERE number = '+14155550110'`).toHaveLength(0);
    } finally {
      await db`UPDATE provider_catalog_entries SET enabled = true WHERE kind = 'phone' AND provider_key = 'twilio'`;
    }
  });

  it("replays a completed idempotent registration before provider checks", async () => {
    const key = crypto.randomUUID();
    const first = await request("POST", endpoint, body("+14155550118"), { "idempotency-key": key });
    expect(first.statusCode, first.body).toBe(201);
    await db`UPDATE provider_catalog_entries SET enabled = false WHERE kind = 'phone' AND provider_key = 'twilio'`;
    try {
      const replay = await request("POST", endpoint, body("+14155550118"), { "idempotency-key": key });
      expect(replay.statusCode, replay.body).toBe(201);
      expect(replay.json()).toEqual(first.json());
    } finally {
      await db`UPDATE provider_catalog_entries SET enabled = true WHERE kind = 'phone' AND provider_key = 'twilio'`;
    }
  });

  it("accepts SMS on a Twilio number now that messaging is a capability, and refuses it when the operator disables the catalogue", async () => {
    // T7 4a: Twilio's sms capability is implemented, so the flag is stored like any other.
    const registered = await request("POST", endpoint, { ...body("+14155550191"), smsEnabled: true }, { "idempotency-key": crypto.randomUUID() });
    expect(registered.statusCode, registered.body).toBe(201);
    expect(registered.json().smsEnabled).toBe(true);

    const created = await request("POST", endpoint, body("+14155550192"), { "idempotency-key": crypto.randomUUID() });
    expect(created.statusCode).toBe(201);
    await db`UPDATE provider_catalog_entries SET enabled = false WHERE kind = 'phone' AND provider_key = 'twilio'`;
    try {
      const refused = await request("PATCH", `${endpoint}/${created.json().id}`, { smsEnabled: true }, { "if-match": '"1"' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.code).toBe("PHONE_NUMBER_CAPABILITY_UNAVAILABLE");
    } finally {
      await db`UPDATE provider_catalog_entries SET enabled = true WHERE kind = 'phone' AND provider_key = 'twilio'`;
    }
    const enabled = await request("PATCH", `${endpoint}/${created.json().id}`, { smsEnabled: true }, { "if-match": '"1"' });
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect(enabled.json().smsEnabled).toBe(true);
    // Turning SMS on re-converges the number with its carrier (to set its SMS route).
    const [job] = await db`SELECT count(*)::int AS n FROM durable_jobs
      WHERE kind = 'telephony.number.provision' AND payload->>'phoneNumberId' = ${created.json().id}`;
    expect(job!.n).toBeGreaterThanOrEqual(2);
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

  it("soft-deletes immediately but retains credentials behind a durable deprovision job", async () => {
    const key = crypto.randomUUID();
    const created = await register("+14155550106", key);
    const id = created.json().id;
    expect((await request("DELETE", `${endpoint}/${id}`, undefined, { "if-match": '"1"' })).statusCode).toBe(204);
    expect((await request("GET", `${endpoint}/${id}`)).statusCode).toBe(404);
    const [row] = await db`SELECT * FROM phone_numbers WHERE id = ${id}`;
    expect(row!.deleted_at).not.toBeNull();
    expect(row!.deletion_requested_at).not.toBeNull();
    expect(row!.deprovisioned_at).toBeNull();
    // Teardown authenticates through the account, so the link outlives the soft delete.
    expect(row!.telephony_provider_account_id).toBe(created.json().providerAccountId);
    const [job] = await db`
      SELECT state FROM durable_jobs
       WHERE kind = 'telephony.number.deprovision' AND payload->>'phoneNumberId' = ${id}
    `;
    expect(job!.state).toBe("pending");
    // The database refuses the erase-first bug even if a future writer bypasses the service.
    await expect(db`
      UPDATE phone_numbers SET telephony_provider_account_id = NULL WHERE id = ${id}
    `).rejects.toMatchObject({ code: "23514" });
    // Nor can the account the teardown depends on be deleted underneath it.
    const accountDelete = await request("DELETE", `/dashboard/v1/telephony/provider-accounts/${created.json().providerAccountId}`);
    expect(accountDelete.statusCode).toBe(409);
    expect(accountDelete.json().error.code).toBe("TELEPHONY_PROVIDER_ACCOUNT_IN_USE");
    const replay = await register("+14155550106", key);
    expect(replay.json()).toEqual(created.json());
    expect((await request("GET", `${endpoint}/${id}`)).statusCode).toBe(404);
    await expect(db`UPDATE phone_numbers SET deleted_at = NULL, revision = revision + 1 WHERE id = ${id}`).rejects.toMatchObject({ code: "23514" });
  });

  it("database rejects incomplete encryption, spoofed activation and identity edits", async () => {
    const created = await register("+14155550107");
    const id = created.json().id;
    await expect(db`UPDATE phone_numbers SET provider_secret_key_version = 1 WHERE id = ${id}`).rejects.toMatchObject({ code: "23514" });
    await expect(db`UPDATE phone_numbers SET registration_status = 'legacy' WHERE id = ${id}`).rejects.toMatchObject({ code: "23514" });
    await expect(db`UPDATE phone_numbers SET number = '+14155550999' WHERE id = ${id}`).rejects.toMatchObject({ code: "23514" });
    await expect(db`UPDATE phone_numbers SET name = 'Bypass revision' WHERE id = ${id}`).rejects.toMatchObject({ code: "23514" });
  });

  it("routes a number to an Assistant and advances the revision", async () => {
    const created = await register("+14155550110");
    const id = created.json().id;
    expect(created.json().inboundTarget).toEqual({ kind: "none" });

    const assistant = await request("POST", "/dashboard/v1/assistants", { name: "Riley" });
    expect(assistant.statusCode, assistant.body).toBe(201);
    const assistantId = assistant.json().id;

    const routed = await request("PATCH", `${endpoint}/${id}`,
      { inboundTarget: { kind: "assistant", assistantId } }, { "if-match": '"1"' });
    expect(routed.statusCode, routed.body).toBe(200);
    expect(routed.json()).toMatchObject({ inboundTarget: { kind: "assistant", assistantId }, revision: 2 });

    const [row] = await db`SELECT * FROM phone_numbers WHERE id = ${id}`;
    expect(row!.inbound_assistant_id).toBe(assistantId);
    expect(row!.inbound_squad_id).toBeNull();

    // Switching arms clears the other one, so no row ever names two answerers.
    const cleared = await request("PATCH", `${endpoint}/${id}`,
      { inboundTarget: { kind: "none" } }, { "if-match": '"2"' });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json().inboundTarget).toEqual({ kind: "none" });
  });

  it("refuses another organization's Assistant exactly as it refuses a missing one", async () => {
    const created = await register("+14155550111");
    const id = created.json().id;

    const foreign = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/assistants", payload: { name: "Not yours" },
      headers: { cookie: otherCookie },
    });
    expect(foreign.statusCode, foreign.body).toBe(201);

    const stolen = await request("PATCH", `${endpoint}/${id}`,
      { inboundTarget: { kind: "assistant", assistantId: foreign.json().id } }, { "if-match": '"1"' });
    const absent = await request("PATCH", `${endpoint}/${id}`,
      { inboundTarget: { kind: "assistant", assistantId: "asst_missing" } }, { "if-match": '"1"' });
    expect(stolen.statusCode).toBe(404);
    expect(stolen.json().error.code).toBe(absent.json().error.code);

    // And the database refuses it even with the service bypassed entirely.
    await expect(
      db`UPDATE phone_numbers SET inbound_assistant_id = ${foreign.json().id}, revision = revision + 1 WHERE id = ${id}`,
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("stores a server header encrypted, never echoes it, and keeps it across an unrelated save", async () => {
    const created = await register("+14155550112");
    const id = created.json().id;
    const headerSecret = "header-token-never-returned";

    const configured = await request("PATCH", `${endpoint}/${id}`, {
      server: {
        url: "https://hooks.example.com/acalys",
        timeoutSeconds: 45,
        headers: [{ name: "X-Trace", value: headerSecret }],
      },
    }, { "if-match": '"1"' });
    expect(configured.statusCode, configured.body).toBe(200);
    // The name and order come back; the value never does.
    expect(configured.json().server).toMatchObject({
      url: "https://hooks.example.com/acalys", timeoutSeconds: 45,
      headers: [{ name: "X-Trace", value: "" }],
    });
    expect(configured.body).not.toContain(headerSecret);

    const [stored] = await db`SELECT * FROM phone_number_server_headers WHERE phone_number_id = ${id}`;
    expect(stored!.value_ciphertext).toBeTruthy();
    expect(JSON.stringify(stored)).not.toContain(headerSecret);
    const [row] = await db`SELECT server FROM phone_numbers WHERE id = ${id}`;
    expect(JSON.stringify(row!.server)).not.toContain(headerSecret);

    // A save that round-trips the blank value keeps the stored ciphertext rather than
    // blanking a working credential.
    const unrelated = await request("PATCH", `${endpoint}/${id}`, {
      server: { timeoutSeconds: 60, headers: [{ name: "X-Trace", value: "" }] },
    }, { "if-match": '"2"' });
    expect(unrelated.statusCode, unrelated.body).toBe(200);
    const [kept] = await db`SELECT * FROM phone_number_server_headers WHERE phone_number_id = ${id}`;
    // The VALUE survives; the ciphertext deliberately does not. A rewrite re-encrypts under a
    // fresh IV, and reusing the old IV to keep the bytes identical would be the actual defect.
    expect(new EncryptionService().decrypt({
      ciphertext: kept!.value_ciphertext as string, iv: kept!.value_iv as string,
      tag: kept!.value_tag as string, keyVersion: kept!.key_version as number,
    }, phoneNumberServerHeaderAad(orgId, id))).toBe(headerSecret);

    // Dropping the name is how a header is removed, and that erases the value.
    const removed = await request("PATCH", `${endpoint}/${id}`, { server: { headers: [] } }, { "if-match": '"3"' });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(await db`SELECT * FROM phone_number_server_headers WHERE phone_number_id = ${id}`).toHaveLength(0);
  });

  it("refuses a destination the runtime must never be pointed at", async () => {
    const created = await register("+14155550113");
    const id = created.json().id;
    for (const url of ["http://hooks.example.com/a", "https://127.0.0.1/a", "https://169.254.169.254/latest"]) {
      const rejected = await request("PATCH", `${endpoint}/${id}`, { server: { url } }, { "if-match": '"1"' });
      expect(rejected.statusCode, url).toBe(422);
    }
    // The database refuses it too, so bypassing the API does not get an SSRF-capable
    // destination stored.
    await expect(db`
      UPDATE phone_numbers
      SET server = jsonb_build_object('url', 'https://127.0.0.1/a', 'timeoutSeconds', 20,
        'headerNames', '[]'::jsonb, 'networkPolicy', jsonb_build_object('staticEgressEnabled', false)),
        revision = revision + 1
      WHERE id = ${id}
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("erases server headers and releases the route when a registration is removed", async () => {
    const created = await register("+14155550114");
    const id = created.json().id;
    await request("PATCH", `${endpoint}/${id}`, {
      server: { url: "https://hooks.example.com/acalys", headers: [{ name: "X-Trace", value: "secret-header" }] },
      fallbackDestination: "+14155559999",
    }, { "if-match": '"1"' });

    expect((await request("DELETE", `${endpoint}/${id}`, undefined, { "if-match": '"2"' })).statusCode).toBe(204);
    expect(await db`SELECT * FROM phone_number_server_headers WHERE phone_number_id = ${id}`).toHaveLength(0);
    const [row] = await db`SELECT * FROM phone_numbers WHERE id = ${id}`;
    expect(row!.server_credential_id).toBeNull();
    expect(row!.fallback_destination).toBe("");
    expect(JSON.stringify(row!.server)).not.toContain("hooks.example.com");
  });

  it("makes a configuration change advance the revision, like every other edit", async () => {
    const created = await register("+14155550115");
    const id = created.json().id;
    // Without this the guard would let routing change under a client that still believes it
    // holds the current revision, and its next If-Match would pass against stale state.
    await expect(db`
      UPDATE phone_numbers SET fallback_destination = '+14155558888' WHERE id = ${id}
    `).rejects.toMatchObject({ code: "23514" });
    await expect(db`
      UPDATE phone_numbers SET server_credential_id = NULL, revision = revision WHERE id = ${id}
    `).resolves.toBeDefined();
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
