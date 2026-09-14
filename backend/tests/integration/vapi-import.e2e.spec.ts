import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/*
 * The Vapi import endpoints (owner decisions, 14 September 2026): the preview always succeeds with
 * a report, apply refuses while anything blocks or the acknowledgements differ from the report,
 * secrets are never imported, and the import is recorded on the creation's audit row.
 */

const SECRET = "SYNTHETIC-VAPI-SECRET-5c4b3a";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

function vapiAssistant(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "Imported Support",
    firstMessage: "Thanks for calling Acme.",
    model: {
      provider: "openai",
      model: "gpt-4o",
      temperature: 0.3,
      messages: [{ role: "system", content: "You are Acme's support assistant." }],
    },
    transcriber: { provider: "deepgram", model: "nova-3", language: "en-US" },
    voice: { provider: "11labs", voiceId: "voice_abc" },
    maxDurationSeconds: 900,
    credentials: [{ provider: "openai", apiKey: SECRET }],
    ...extra,
  };
}

describe.sequential("Vapi import endpoints", () => {
  let app: NestFastifyApplication;
  let sql: postgres.Sql;
  let cookie = "";
  let apiToken = "";
  let restrictedToken = "";

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as never);

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    sql = postgres(url, { max: 1 });
    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "vapi-import@example.com", password: "correct-horse-battery-staple", organizationName: "Vapi Import Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);

    const key = await inject({
      method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie },
      payload: { name: "import-api", scopes: ["assistant:read", "assistant:write"] },
    });
    expect(key.statusCode).toBe(201);
    apiToken = json<any>(key).token;

    const existing = await inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Allowlisted" } });
    const restricted = await inject({
      method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie },
      payload: { name: "restricted", scopes: ["assistant:read", "assistant:write"], allowedOrigins: [], allowedAssistants: [json<any>(existing).id] },
    });
    expect(restricted.statusCode).toBe(201);
    restrictedToken = json<any>(restricted).token;
  });

  afterAll(async () => {
    await sql?.end();
    await app?.close();
  });

  async function preview(source: unknown, headers: Record<string, string> = { cookie }, url = "/dashboard/v1/assistants/import/vapi/preview") {
    const response = await inject({ method: "POST", url, headers, payload: { source } });
    expect(response.statusCode).toBe(200);
    return json<any>(response);
  }

  it("previews a Vapi Assistant with a report on every field, never echoing a secret", async () => {
    const response = await inject({ method: "POST", url: "/dashboard/v1/assistants/import/vapi/preview", headers: { cookie }, payload: { source: vapiAssistant() } });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(SECRET);
    const body = json<any>(response);
    expect(body.blockingPaths).toEqual([]);
    expect(body.report).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "voice.provider", disposition: "converted", home: "voice.provider" }),
      expect.objectContaining({ path: "credentials", disposition: "secret_not_imported" }),
    ]));
    expect(body.assistant.voice).toMatchObject({ provider: "elevenlabs", voiceId: "voice_abc" });
  });

  it("still returns a report for content that is not a Vapi Assistant at all", async () => {
    const body = await preview("definitely not an assistant");
    expect(body.blockingPaths).toEqual([""]);
  });

  it("refuses to apply while anything blocks, naming the blocking paths", async () => {
    const source = vapiAssistant();
    (source.model as Record<string, unknown>).tools = [{ type: "apiRequest", url: "https://api.acme.example/orders", method: "GET" }];
    const response = await inject({
      method: "POST", url: "/dashboard/v1/assistants/import/vapi", headers: { cookie },
      payload: { source, acknowledgedOmissions: [] },
    });
    expect(response.statusCode).toBe(422);
    expect(json<any>(response)).toMatchObject({ error: { code: "IMPORT_BLOCKED" } });
    expect(response.body).toContain("model.tools");
  });

  it("refuses to apply unless exactly the reported omissions are acknowledged", async () => {
    const source = vapiAssistant();
    const { acknowledgeablePaths } = await preview(source);
    expect(acknowledgeablePaths.length).toBeGreaterThan(0);

    const missing = await inject({
      method: "POST", url: "/dashboard/v1/assistants/import/vapi", headers: { cookie },
      payload: { source, acknowledgedOmissions: acknowledgeablePaths.slice(1) },
    });
    expect(missing.statusCode).toBe(422);
    expect(json<any>(missing)).toMatchObject({ error: { code: "IMPORT_ACKNOWLEDGEMENT_REQUIRED" } });

    const extra = await inject({
      method: "POST", url: "/dashboard/v1/assistants/import/vapi", headers: { cookie },
      payload: { source, acknowledgedOmissions: [...acknowledgeablePaths, "voicemailDetection"] },
    });
    expect(extra.statusCode).toBe(422);
    expect(extra.body).toContain("voicemailDetection");
  });

  it("imports the Assistant once acknowledged, records it on the audit row, and stores no secret anywhere", async () => {
    const source = vapiAssistant();
    const { acknowledgeablePaths } = await preview(source);
    const applied = await inject({
      method: "POST", url: "/dashboard/v1/assistants/import/vapi",
      headers: { cookie, "idempotency-key": "vapi-import-1" },
      payload: { source, acknowledgedOmissions: acknowledgeablePaths },
    });
    expect(applied.statusCode).toBe(201);
    expect(applied.body).not.toContain(SECRET);
    const { assistantId } = json<any>(applied);
    expect(applied.headers.location).toBe(`/dashboard/v1/assistants/${assistantId}`);

    const fetched = json<any>(await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie } }));
    expect(fetched).toMatchObject({
      name: "Imported Support",
      model: { provider: "openai", model: "gpt-4o", systemPrompt: "You are Acme's support assistant.", firstMessage: "Thanks for calling Acme." },
      voice: { provider: "elevenlabs", voiceId: "voice_abc" },
      advanced: { maxDurationSeconds: 900 },
      tools: [],
    });

    const [audit] = await sql`select metadata from audit_events where resource_id = ${assistantId} and action = 'assistant.created'`;
    expect(audit?.metadata).toMatchObject({ import: { source: "vapi", secretsNotImported: ["credentials"] } });

    // Nowhere: not the Assistant, not the audit trail, not the idempotency record, not the outbox.
    for (const table of ["assistants", "audit_events", "idempotency_keys", "platform_event_outbox"]) {
      const exists = await sql`select to_regclass(${table}) as present`;
      if (!exists[0]?.present) continue;
      const [row] = await sql.unsafe(`select count(*)::int as hits from ${table} t where t::text like $1`, [`%${SECRET}%`]);
      expect(row?.hits, table).toBe(0);
    }

    // The same key and source replays the same Assistant; the same key with another source conflicts.
    const replay = await inject({
      method: "POST", url: "/dashboard/v1/assistants/import/vapi",
      headers: { cookie, "idempotency-key": "vapi-import-1" },
      payload: { source, acknowledgedOmissions: acknowledgeablePaths },
    });
    expect(replay.statusCode).toBe(201);
    expect(json<any>(replay).assistantId).toBe(assistantId);
    const renamed = { ...source, name: "Different" };
    const conflict = await inject({
      method: "POST", url: "/dashboard/v1/assistants/import/vapi",
      headers: { cookie, "idempotency-key": "vapi-import-1" },
      payload: { source: renamed, acknowledgedOmissions: (await preview(renamed)).acknowledgeablePaths },
    });
    expect(conflict.statusCode).toBe(409);
  });

  it("previews and imports through the public API with an Assistant-writing key", async () => {
    const source = vapiAssistant({ name: "Imported via API" });
    const headers = { authorization: `Bearer ${apiToken}` };
    const { acknowledgeablePaths } = await preview(source, headers, "/assistant/import/vapi/preview");
    const applied = await inject({ method: "POST", url: "/assistant/import/vapi", headers, payload: { source, acknowledgedOmissions: acknowledgeablePaths } });
    expect(applied.statusCode).toBe(201);
    expect(applied.headers.location).toBe(`/assistant/${json<any>(applied).assistantId}`);
  });

  it("refuses an import through a key restricted to existing Assistants", async () => {
    const response = await inject({
      method: "POST", url: "/assistant/import/vapi", headers: { authorization: `Bearer ${restrictedToken}` },
      payload: { source: vapiAssistant(), acknowledgedOmissions: [] },
    });
    expect(response.statusCode).toBe(403);
  });
});
