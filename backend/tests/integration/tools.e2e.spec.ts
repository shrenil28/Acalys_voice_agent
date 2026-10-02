import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

async function signup(app: NestFastifyApplication, email: string, organizationName: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

async function login(app: NestFastifyApplication, email: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/auth/login",
    payload: { email, password: "correct-horse-battery-staple" },
  });
  expect(response.statusCode).toBe(200);
  return sessionCookie(response.headers["set-cookie"]);
}

async function createTool(app: NestFastifyApplication, cookie: string, apiType = "function", name = "function_tool", headers: Record<string, string> = {}) {
  return app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/tools", headers: { cookie, ...headers }, payload: { name, apiType },
  });
}

describe.sequential("tools production slice", () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  it("creates backend-owned tool identity with the exact current frontend defaults", async () => {
    const owner = await signup(app, "tool-owner@example.com", "Tool Org");
    const created = await createTool(app, owner.cookie, "voicemail", "voicemail_tool");
    expect(created.statusCode).toBe(201);
    expect(created.headers.etag).toBe('"1"');
    const tool = json<any>(created);
    expect(tool.id).toMatch(/^tool_/);
    expect(tool).toMatchObject({
      name: "voicemail_tool", apiType: "voicemail", version: "v1", draft: false,
      async: false, strict: false, dtmf: { sendViaSipInfo: false },
      sms: { fromNumber: "", toNumber: "", messageBody: "" },
    });
    expect(tool.description).toContain("voicemail");
    expect(tool.parameters).toEqual({ properties: [], locked: false });
    expect(tool.fn).toMatchObject({ httpMethod: "GET", timeoutSec: 20, credential: "none", headers: [] });
    expect(tool.messages).toHaveLength(1);
    expect(tool.messages[0].id).toMatch(/^tlp_/);
    expect(tool.createdAt).toMatch(/Z$/);
  });

  it("makes tool creation idempotent and rejects key reuse with a different body", async () => {
    const cookie = await login(app, "tool-owner@example.com");
    const first = await createTool(app, cookie, "function", "once", { "idempotency-key": "tool-create-1" });
    const replay = await createTool(app, cookie, "function", "once", { "idempotency-key": "tool-create-1" });
    expect(first.statusCode).toBe(201);
    expect(replay.statusCode).toBe(201);
    expect(json<any>(replay).id).toBe(json<any>(first).id);

    const different = await createTool(app, cookie, "query", "different", { "idempotency-key": "tool-create-1" });
    expect(different.statusCode).toBe(409);
    expect(json<any>(different).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("server-owns nested ids, encrypts normalized HTTP header values, and preserves existing nested ids", async () => {
    const cookie = await login(app, "tool-owner@example.com");
    const created = await createTool(app, cookie, "function", "headers_tool");
    const tool = json<any>(created);
    const clientHeaderId = "client-generated-header-id";
    const secretHeader = "Bearer extremely-sensitive-value";
    const patched = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: { fn: { headers: [{ id: clientHeaderId, name: "Authorization", value: secretHeader }] } },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.headers.etag).toBe('"2"');
    const updated = json<any>(patched);
    expect(updated.draft).toBe(true);
    expect(updated.fn.headers).toHaveLength(1);
    expect(updated.fn.headers[0].id).toMatch(/^tlp_/);
    expect(updated.fn.headers[0].id).not.toBe(clientHeaderId);
    expect(updated.fn.headers[0].value).toBe(secretHeader);

    const serverHeaderId = updated.fn.headers[0].id;
    const noop = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie, "if-match": patched.headers.etag as string },
      payload: { fn: { headers: updated.fn.headers } },
    });
    expect(noop.statusCode).toBe(200);
    expect(noop.headers.etag).toBe('"2"');
    expect(json<any>(noop).fn.headers[0].id).toBe(serverHeaderId);

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const [stored] = await sql<{ value_ciphertext: string; value_iv: string; value_tag: string }[]>`
        SELECT h.value_ciphertext, h.value_iv, h.value_tag
        FROM tool_draft_http_headers h
        JOIN tool_drafts d ON d.id = h.draft_id
        WHERE h.tool_id = ${tool.id}
      `;
      expect(stored?.value_ciphertext).toBeTruthy();
      expect(stored?.value_ciphertext).not.toBe(secretHeader);
      expect(stored?.value_iv).toBeTruthy();
      expect(stored?.value_tag).toBeTruthy();
      const [leaks] = await sql<{ audit_text: string; outbox_text: string }[]>`
        SELECT
          COALESCE((SELECT string_agg(metadata::text, ' ') FROM audit_events WHERE resource_id = ${tool.id}), '') audit_text,
          COALESCE((SELECT string_agg(payload::text, ' ') FROM outbox_events WHERE aggregate_id = ${tool.id}), '') outbox_text
      `;
      expect(leaks?.audit_text).not.toContain(secretHeader);
      expect(leaks?.outbox_text).not.toContain(secretHeader);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("uses optimistic concurrency and makes semantic no-op edits revision-neutral", async () => {
    const cookie = await login(app, "tool-owner@example.com");
    const created = await createTool(app, cookie, "dtmf", "etag_tool");
    const tool = json<any>(created);

    const noop = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie, "if-match": created.headers.etag as string }, payload: { name: tool.name },
    });
    expect(noop.statusCode).toBe(200);
    expect(noop.headers.etag).toBe('"1"');
    expect(json<any>(noop).draft).toBe(false);

    const changed = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie, "if-match": created.headers.etag as string }, payload: { description: "changed" },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).toBe('"2"');
    expect(json<any>(changed).draft).toBe(true);

    const stale = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie, "if-match": created.headers.etag as string }, payload: { description: "stale" },
    });
    expect(stale.statusCode).toBe(412);
  });

  it("permits incomplete drafts but blocks invalid publication, then publishes valid state idempotently", async () => {
    const cookie = await login(app, "tool-owner@example.com");
    const created = await createTool(app, cookie, "apiRequest", "api_request_tool");
    const tool = json<any>(created);
    const edit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie, "if-match": created.headers.etag as string }, payload: { name: "" },
    });
    expect(edit.statusCode).toBe(200);
    expect(json<any>(edit).draft).toBe(true);

    const invalidPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`, headers: { cookie, "if-match": edit.headers.etag as string },
    });
    expect(invalidPublish.statusCode).toBe(422);
    expect(json<any>(invalidPublish).error.details).toHaveProperty("name");
    expect(json<any>(invalidPublish).error.details).toHaveProperty("fn.requestUrl");

    const fixed = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie, "if-match": edit.headers.etag as string },
      payload: { name: "api_request_tool", fn: { requestUrl: "https://api.example.com/v1/action", httpMethod: "POST" } },
    });
    expect(fixed.statusCode).toBe(200);
    const published = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`, headers: { cookie, "if-match": fixed.headers.etag as string },
    });
    expect(published.statusCode).toBe(200);
    expect(json<any>(published).draft).toBe(false);
    const publishedEtag = published.headers.etag as string;

    const repeated = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`, headers: { cookie, "if-match": publishedEtag },
    });
    expect(repeated.statusCode).toBe(200);
    expect(repeated.headers.etag).toBe(publishedEtag);
  });

  it("normalizes OAuth credential references and prevents deletion while an active tool uses one", async () => {
    const cookie = await login(app, "tool-owner@example.com");
    const credentialResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie }, payload: {
        name: "Tool OAuth", tokenUrl: "https://identity.example.com/token", clientId: "tool-client", clientSecret: "tool-secret", scope: "read",
      },
    });
    expect(credentialResponse.statusCode).toBe(201);
    const credential = json<any>(credentialResponse);
    const created = await createTool(app, cookie, "function", "credential_tool");
    const tool = json<any>(created);
    const attached = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie, "if-match": created.headers.etag as string },
      payload: { fn: { credential: credential.id } },
    });
    expect(attached.statusCode).toBe(200);
    expect(json<any>(attached).fn.credential).toBe(credential.id);

    const blockedDelete = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/credentials/${credential.id}`, headers: { cookie },
    });
    expect(blockedDelete.statusCode).toBe(409);
    expect(json<any>(blockedDelete).error.code).toBe("CREDENTIAL_IN_USE");
    expect(json<any>(blockedDelete).error.details.toolId).toBe(tool.id);

    const detached = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie, "if-match": attached.headers.etag as string },
      payload: { fn: { credential: "none" } },
    });
    expect(detached.statusCode).toBe(200);
    const deleted = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/credentials/${credential.id}`, headers: { cookie },
    });
    expect(deleted.statusCode).toBe(204);
  });

  it("refuses cross-tenant credential and assistant references without leaking whether they exist", async () => {
    const ownerB = await signup(app, "tool-owner-b@example.com", "Tool Org B");
    const cookieA = await login(app, "tool-owner@example.com");
    const credentialB = json<any>(await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie: ownerB.cookie }, payload: {
        name: "Org B OAuth", tokenUrl: "https://identity-b.example.com/token", clientId: "b", clientSecret: "b-secret", scope: "",
      },
    }));
    const assistantB = json<any>(await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: ownerB.cookie }, payload: { name: "Org B Assistant" },
    }));
    const toolAResponse = await createTool(app, cookieA, "function", "tenant_tool");
    const toolA = json<any>(toolAResponse);

    const foreignCredential = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${toolA.id}`, headers: { cookie: cookieA, "if-match": toolAResponse.headers.etag as string }, payload: { fn: { credential: credentialB.id } },
    });
    expect(foreignCredential.statusCode).toBe(404);
    expect(json<any>(foreignCredential).error.code).toBe("CREDENTIAL_NOT_FOUND");

    const foreignAssistant = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${toolA.id}`, headers: { cookie: cookieA, "if-match": toolAResponse.headers.etag as string },
      payload: { handoff: { destinations: [{ id: "client", type: "assistant", assistantName: "Known name", assistantId: assistantB.id, contextPlan: "all", description: "" }] } },
    });
    expect(foreignAssistant.statusCode).toBe(404);
    expect(json<any>(foreignAssistant).error.code).toBe("ASSISTANT_NOT_FOUND");
  });

  it("soft-deletes tools with tenant scoping", async () => {
    const cookieA = await login(app, "tool-owner@example.com");
    const ownerB = await login(app, "tool-owner-b@example.com");
    const created = await createTool(app, cookieA, "sms", "private_tool");
    const tool = json<any>(created);

    const crossDelete = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie: ownerB, "if-match": created.headers.etag as string },
    });
    expect(crossDelete.statusCode).toBe(404);

    const removed = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie: cookieA, "if-match": created.headers.etag as string },
    });
    expect(removed.statusCode).toBe(204);
    const gone = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie: cookieA } });
    expect(gone.statusCode).toBe(404);
  });

  it("refuses to save a transfer destination that is an emergency number, by phone or SIP", async () => {
    const cookie = await login(app, "tool-owner@example.com");
    const created = await createTool(app, cookie, "transferCall", "emergency_transfer");
    expect(created.statusCode).toBe(201);
    const tool = json<any>(created);
    const destination = (overrides: Record<string, unknown>) => ({
      id: "dest_emergency", kind: "phone", phoneNumber: "+14155550100", enforceE164: true, extension: "", callerId: "",
      sipUri: "", messageToCustomer: "", description: "Front desk",
      transferPlan: { mode: "blind-transfer", sipVerb: "refer", fallbackMessage: "", endCallIfTransferFails: false },
      ...overrides,
    });
    for (const overrides of [{ phoneNumber: "911", enforceE164: false }, { kind: "sip", sipUri: "sip:112@pbx.example.com" }]) {
      const refused = await app.getHttpAdapter().getInstance().inject({
        method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
        headers: { cookie, "if-match": created.headers.etag as string },
        payload: { destinations: [destination(overrides)] },
      });
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.body).toContain("does not transfer callers to emergency numbers");
    }
    // An ordinary extension on the customer's PBX is not an emergency number.
    const saved = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: { destinations: [destination({ kind: "sip", sipUri: "sip:101@pbx.example.com" })] },
    });
    expect(saved.statusCode, saved.body).toBe(200);
  });
});
