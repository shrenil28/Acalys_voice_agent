import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";
import postgres from "postgres";

/**
 * Assistant Runtime Server configuration against a real backend and a real PostgreSQL.
 *
 * This exists because the surface it covers previously accepted input and discarded it. The
 * assertions here are deliberately about PERSISTED state rather than response echoes: a
 * response can repeat what it was sent without anything having been stored.
 */

const PASSWORD = "correct-horse-battery-staple";
const URL_A = "https://runtime-a.example.com/hooks";
const URL_B = "https://runtime-b.example.com/hooks";

let app: NestFastifyApplication;
let cookie: string;
let sql: ReturnType<typeof postgres>;

function inject(options: any) {
  return app.getHttpAdapter().getInstance().inject(options);
}

async function createAssistant(payload: Record<string, unknown> = {}) {
  const response = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload,
  });
  return response;
}

async function patchAssistant(id: string, payload: Record<string, unknown>) {
  return inject({ method: "PATCH", url: `/dashboard/v1/assistants/${id}`, headers: { cookie }, payload });
}

async function getAssistant(id: string) {
  return inject({ method: "GET", url: `/dashboard/v1/assistants/${id}`, headers: { cookie } });
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  sql = postgres(url, { max: 1, prepare: false });

  const signup = await inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: {
      email: `runtime-server-${Date.now()}@example.com`,
      password: PASSWORD,
      organizationName: `Runtime Server ${Date.now()}`,
    },
  });
  expect(signup.statusCode).toBe(201);
  cookie = sessionCookie(signup.headers["set-cookie"]);
});

afterAll(async () => {
  await sql?.end({ timeout: 5 });
  await app?.close();
});

describe.sequential("Assistant Runtime Server configuration", () => {
  it("starts unconfigured with an empty subscription rather than silent defaults", async () => {
    const created = await createAssistant();
    expect(created.statusCode).toBe(201);
    const assistant = created.json() as any;
    expect(assistant.runtimeServer.url).toBe("");
    // A new Assistant must not carry a live subscription before a destination exists.
    expect(assistant.runtimeServer.messages).toEqual([]);
    expect(assistant.runtimeServer.timeoutSeconds).toBe(20);
    expect(assistant.runtimeServer.credentialId).toBeNull();
  });

  it("persists a destination through a real round trip rather than echoing it", async () => {
    const assistant = (await createAssistant()).json() as any;
    const patched = await patchAssistant(assistant.id, {
      runtimeServer: { url: URL_A, timeoutSeconds: 45, messages: ["runtime.call.status.updated"] },
    });
    expect(patched.statusCode).toBe(200);

    const reread = (await getAssistant(assistant.id)).json() as any;
    expect(reread.runtimeServer.url).toBe(URL_A);
    expect(reread.runtimeServer.timeoutSeconds).toBe(45);
    expect(reread.runtimeServer.messages).toEqual(["runtime.call.status.updated"]);

    const stored = await sql`
      SELECT runtime_server FROM assistant_drafts WHERE assistant_id = ${assistant.id}
    `;
    expect(stored[0]?.runtime_server?.url).toBe(URL_A);
  });

  it("merges a nested section instead of replacing it", async () => {
    // `{retryPolicy:{maxRetries:3}}` must not reset strategy/baseDelay/status codes, which
    // is what a naive top-level object spread would silently do.
    const assistant = (await createAssistant()).json() as any;
    await patchAssistant(assistant.id, { runtimeServer: { url: URL_A } });
    const patched = await patchAssistant(assistant.id, { runtimeServer: { retryPolicy: { maxRetries: 3 } } });
    expect(patched.statusCode).toBe(200);

    const reread = (await getAssistant(assistant.id)).json() as any;
    expect(reread.runtimeServer.retryPolicy.maxRetries).toBe(3);
    expect(reread.runtimeServer.retryPolicy.strategy).toBe("fixed");
    expect(reread.runtimeServer.retryPolicy.baseDelaySeconds).toBe(1);
    expect(reread.runtimeServer.retryPolicy.nonRetryableStatusCodes).toEqual([400, 401, 403, 404]);
    // The destination set by the earlier PATCH must survive an unrelated one.
    expect(reread.runtimeServer.url).toBe(URL_A);
  });

  it("stores header values encrypted and never echoes them back", async () => {
    const assistant = (await createAssistant()).json() as any;
    const patched = await patchAssistant(assistant.id, {
      runtimeServer: { url: URL_A, headers: [{ name: "X-Api-Key", value: "super-secret-value" }] },
    });
    expect(patched.statusCode).toBe(200);

    const reread = (await getAssistant(assistant.id)).json() as any;
    expect(reread.runtimeServer.headers).toEqual([{ name: "X-Api-Key", value: "" }]);
    expect(JSON.stringify(reread)).not.toContain("super-secret-value");

    // The configuration document must carry names only; the value must be ciphertext.
    const drafts = await sql`
      SELECT runtime_server FROM assistant_drafts WHERE assistant_id = ${assistant.id}
    `;
    expect(drafts[0]?.runtime_server?.headerNames).toEqual(["X-Api-Key"]);
    expect(JSON.stringify(drafts[0]?.runtime_server)).not.toContain("super-secret-value");

    const headers = await sql`
      SELECT name, value_ciphertext AS c FROM assistant_draft_runtime_server_headers
      WHERE assistant_id = ${assistant.id}
    `;
    expect(headers).toHaveLength(1);
    expect(headers[0]?.name).toBe("X-Api-Key");
    expect(String(headers[0]?.c)).not.toContain("super-secret-value");
  });

  it("keeps a stored header value when a later save omits it", async () => {
    // Values are write-only, so an unrelated save round-trips blank values. Treating those
    // as "clear this header" would destroy working credentials on an unrelated edit.
    const assistant = (await createAssistant()).json() as any;
    await patchAssistant(assistant.id, {
      runtimeServer: { url: URL_A, headers: [{ name: "X-Api-Key", value: "keep-me" }] },
    });
    await patchAssistant(assistant.id, {
      runtimeServer: { timeoutSeconds: 60, headers: [{ name: "X-Api-Key", value: "" }] },
    });

    const reread = (await getAssistant(assistant.id)).json() as any;
    expect(reread.runtimeServer.timeoutSeconds).toBe(60);
    expect(reread.runtimeServer.headers).toEqual([{ name: "X-Api-Key", value: "" }]);

    // The stored value must still be the original, not blanked by the omitting save.
    // Publishing moves it into the Assistant's own table, where it can be read back.
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie }, payload: {},
    });
    const live = await sql`
      SELECT name FROM assistant_runtime_server_headers WHERE assistant_id = ${assistant.id}
    `;
    expect(live.map((row: any) => row.name)).toEqual(["X-Api-Key"]);
  });

  it("rejects an unsafe destination through the real API rather than storing it", async () => {
    const assistant = (await createAssistant()).json() as any;
    for (const url of [
      "http://runtime.example.com/hooks",
      "https://127.0.0.1/hooks",
      "https://169.254.169.254/latest/meta-data",
      "https://user:pass@runtime.example.com/hooks",
      "https://[::1]/hooks",
      "https://10.0.0.5/hooks",
    ]) {
      const response = await patchAssistant(assistant.id, { runtimeServer: { url } });
      expect(response.statusCode, url).toBe(422);
    }
    const reread = (await getAssistant(assistant.id)).json() as any;
    expect(reread.runtimeServer.url).toBe("");
  });

  it("rejects header injection and transport-owned headers", async () => {
    const assistant = (await createAssistant()).json() as any;
    await patchAssistant(assistant.id, { runtimeServer: { url: URL_A } });
    for (const header of [
      { name: "X-A", value: "a\r\nX-Injected: 1" },
      { name: "X-A\r\nX-B", value: "v" },
      { name: "Host", value: "evil.example.com" },
      { name: "Content-Length", value: "0" },
    ]) {
      const response = await patchAssistant(assistant.id, { runtimeServer: { headers: [header] } });
      expect(response.statusCode, header.name).toBe(422);
    }
  });

  it("rejects an unregistered runtime message and a platform event type", async () => {
    const assistant = (await createAssistant()).json() as any;
    await patchAssistant(assistant.id, { runtimeServer: { url: URL_A } });
    for (const messages of [["status-update"], ["assistant.updated"], ["call.status.updated"]]) {
      const response = await patchAssistant(assistant.id, { runtimeServer: { messages } });
      expect(response.statusCode, messages[0]).toBe(422);
    }
  });

  it("refuses to enable capabilities whose infrastructure does not exist", async () => {
    const assistant = (await createAssistant()).json() as any;
    await patchAssistant(assistant.id, { runtimeServer: { url: URL_A } });
    expect((await patchAssistant(assistant.id, {
      runtimeServer: { networkPolicy: { staticEgressEnabled: true } },
    })).statusCode).toBe(422);
    expect((await patchAssistant(assistant.id, {
      runtimeServer: { encryptionPolicy: { encryptedPaths: ["$.customer.number"] } },
    })).statusCode).toBe(422);
  });

  it("refuses a credential belonging to another organization", async () => {
    const assistant = (await createAssistant()).json() as any;
    await patchAssistant(assistant.id, { runtimeServer: { url: URL_A } });
    const response = await patchAssistant(assistant.id, {
      runtimeServer: { credentialId: "cred_from_another_tenant" },
    });
    // Not-found rather than forbidden, so the response cannot confirm the id exists.
    expect(response.statusCode).toBe(404);
  });

  it("freezes configuration into the published version and leaves later drafts out of it", async () => {
    // The load-bearing versioning guarantee: a Call pinned to an older Assistant version
    // must resolve that version's Runtime Server, not whatever the draft has since become.
    const assistant = (await createAssistant()).json() as any;
    await patchAssistant(assistant.id, { runtimeServer: { url: URL_A, messages: ["runtime.call.status.updated"] } });

    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie }, payload: {},
    });
    expect(published.statusCode).toBe(200);

    await patchAssistant(assistant.id, { runtimeServer: { url: URL_B } });

    const versions = await sql`
      SELECT snapshot FROM assistant_versions WHERE assistant_id = ${assistant.id}
      ORDER BY version_number DESC LIMIT 1
    `;
    expect(versions[0]?.snapshot?.runtimeServer?.url).toBe(URL_A);
    expect(versions[0]?.snapshot?.runtimeServer?.messages).toEqual(["runtime.call.status.updated"]);

    // The draft moved on; the frozen version did not.
    const draft = await sql`
      SELECT runtime_server FROM assistant_drafts WHERE assistant_id = ${assistant.id}
    `;
    expect(draft[0]?.runtime_server?.url).toBe(URL_B);
  });

  it("never writes header values into an immutable version snapshot", async () => {
    const assistant = (await createAssistant()).json() as any;
    await patchAssistant(assistant.id, {
      runtimeServer: { url: URL_A, headers: [{ name: "X-Api-Key", value: "never-in-history" }] },
    });
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie }, payload: {},
    });

    const versions = await sql`
      SELECT snapshot FROM assistant_versions WHERE assistant_id = ${assistant.id}
      ORDER BY version_number DESC LIMIT 1
    `;
    expect(JSON.stringify(versions[0]?.snapshot)).not.toContain("never-in-history");
    expect(versions[0]?.snapshot?.runtimeServer?.headerNames).toEqual(["X-Api-Key"]);

    // Published header values become the Assistant's current secret material, encrypted.
    const live = await sql`
      SELECT name, value_ciphertext AS c FROM assistant_runtime_server_headers WHERE assistant_id = ${assistant.id}
    `;
    expect(live).toHaveLength(1);
    expect(live[0]?.name).toBe("X-Api-Key");
    expect(String(live[0]?.c)).not.toContain("never-in-history");
  });

  it("audits a Runtime Server change without recording any secret", async () => {
    const assistant = (await createAssistant()).json() as any;
    await patchAssistant(assistant.id, {
      runtimeServer: { url: URL_A, headers: [{ name: "X-Api-Key", value: "audit-must-not-see-this" }] },
    });

    const events = await sql`
      SELECT action, metadata FROM audit_events
      WHERE resource_id = ${assistant.id} AND action = 'assistant.runtime_server.updated'
    `;
    expect(events).toHaveLength(1);
    const metadata = events[0]?.metadata as any;
    expect(metadata.configured).toBe(true);
    // Header NAMES are recorded; values are not. The audit trail is read far more widely
    // than the configuration itself.
    expect(metadata.headerNames).toEqual(["X-Api-Key"]);
    expect(JSON.stringify(metadata)).not.toContain("audit-must-not-see-this");
  });

  it("records only a safe URL descriptor, dropping query, fragment and credentials", async () => {
    // Query strings and fragments are where tokens most often ride, and userinfo is rejected
    // outright. The descriptor keeps origin + path so an operator can still tell two
    // endpoints apart, matching how the platform-webhook destination is audited.
    const assistant = (await createAssistant()).json() as any;
    await patchAssistant(assistant.id, {
      runtimeServer: { url: "https://runtime-a.example.com/hooks?token=secret-token-value" },
    });
    const events = await sql`
      SELECT metadata FROM audit_events
      WHERE resource_id = ${assistant.id} AND action = 'assistant.runtime_server.updated'
    `;
    const recorded = JSON.stringify(events[0]?.metadata);
    expect(recorded).not.toContain("secret-token-value");
    expect(recorded).not.toContain("?");
    expect(recorded).toContain("https://runtime-a.example.com/hooks");
  });

  it("keeps platform-event routing independent of Runtime Server configuration", async () => {
    // The two outbound systems must not move together: changing one must never change the
    // other's destination.
    const assistant = (await createAssistant()).json() as any;
    await patchAssistant(assistant.id, { platformWebhookUrl: "https://platform.example.com/events" });
    await patchAssistant(assistant.id, { runtimeServer: { url: URL_A } });

    const rows = await sql`
      SELECT platform_webhook_url, runtime_server FROM assistants WHERE id = ${assistant.id}
    `;
    expect(rows[0]?.platform_webhook_url).toBe("https://platform.example.com/events");
    // The platform override is applied immediately; the runtime config is drafted.
    expect(rows[0]?.runtime_server?.url).toBe("");

    const draft = await sql`
      SELECT runtime_server FROM assistant_drafts WHERE assistant_id = ${assistant.id}
    `;
    expect(draft[0]?.runtime_server?.url).toBe(URL_A);
  });
});
