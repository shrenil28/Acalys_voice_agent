import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";
import postgres from "postgres";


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

async function createAssistant(app: NestFastifyApplication, cookie: string, payload: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/assistants",
    headers: { cookie, ...headers },
    payload,
  });
}

describe.sequential("auth + assistants production vertical slice", () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  it("creates a real owner session and never trusts an orgId from an assistant body", async () => {
    const { cookie, body: auth } = await signup(app, "owner-a@example.com", "Org A");
    expect(auth.role).toBe("owner");
    expect(auth.organization.id).toMatch(/^org_/);

    const rejected = await createAssistant(app, cookie, { name: "Bad", orgId: "org_attacker" });
    expect(rejected.statusCode).toBe(422);

    const created = await createAssistant(app, cookie, { name: "Riley" });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);
    expect(assistant.id).toMatch(/^asst_/);
    expect(assistant.orgId).toBe(auth.organization.id);
    expect(assistant.name).toBe("Riley");
  });


  it("reports authoritative total counts independently of cursor page size", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" },
    });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    await createAssistant(app, cookie, { name: "Count A" });
    await createAssistant(app, cookie, { name: "Count B" });

    const firstPage = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/assistants?limit=1&search=Count", headers: { cookie },
    });
    expect(firstPage.statusCode).toBe(200);
    expect(json<any[]>(firstPage)).toHaveLength(1);
    expect(Number(firstPage.headers["x-total-count"])).toBe(2);
    expect(firstPage.headers["x-next-cursor"]).toBeTruthy();

    const filtered = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/assistants?limit=1&search=Count%20A", headers: { cookie },
    });
    expect(Number(filtered.headers["x-total-count"])).toBe(1);
  });

  it("applies exact frontend defaults and never returns a persisted server URL secret", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" },
    });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    const created = await createAssistant(app, cookie, {
      runtimeServer: { url: "https://example.com/webhook" }, advanced: { serverUrlSecret: "never-echo-this" },
    });
    const assistant = json<any>(created);
    expect(assistant.transcriber).toEqual({ provider: "deepgram", model: "nova-3", language: "en-US" });
    expect(assistant.model.provider).toBe("openai");
    expect(assistant.model.model).toBe("gpt-4o");
    expect(assistant.voice).toMatchObject({ provider: "acalys", voiceId: "elliot-acalys-001", name: "Elliot" });
    expect(assistant.advanced).toMatchObject({ silenceTimeoutSeconds: 30, maxDurationSeconds: 600, recordingEnabled: true });
    expect(assistant.advanced.serverUrlSecret).toBe("");

    const fetched = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie } });
    expect(json<any>(fetched).advanced.serverUrlSecret).toBe("");
  });

  it("merges partial nested PATCH values and rejects stale ETags", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" } });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    const created = await createAssistant(app, cookie, { name: "Patch Me", model: { systemPrompt: "keep-me", temperature: 0.7 } });
    const assistant = json<any>(created);
    const etag = created.headers.etag as string;

    const patched = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/model`, headers: { cookie, "if-match": etag }, payload: { temperature: 0.2 },
    });
    expect(patched.statusCode).toBe(200);
    expect(json<any>(patched).model.systemPrompt).toBe("keep-me");
    expect(json<any>(patched).model.temperature).toBe(0.2);

    const stale = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie, "if-match": etag }, payload: { name: "Stale writer" },
    });
    expect(stale.statusCode).toBe(412);
    expect(json<any>(stale).error.code).toBe("REVISION_MISMATCH");
  });

  it("drops the previous provider's own voice settings when a voice PATCH switches provider (M2D)", async () => {
    // A patch body cannot remove a key, so a plain merge would carry OpenAI's `tts-1` onto a
    // Deepgram voice and publishing would refuse a model nobody chose for Deepgram.
    const login = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" } });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    const created = await createAssistant(app, cookie, {
      name: "Voice switch",
      voice: { provider: "openai", voiceId: "alloy", name: "Alloy", model: "tts-1", speed: 1.2 },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);

    const switched = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/voice`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: { provider: "deepgram", voiceId: "thalia", name: "Thalia" },
    });
    expect(switched.statusCode).toBe(200);
    const voice = json<any>(switched).voice;
    expect(voice).toMatchObject({ provider: "deepgram", voiceId: "thalia", name: "Thalia", speed: 1.2 });
    expect(voice).not.toHaveProperty("model");

    const published = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": switched.headers.etag as string },
    });
    expect(published.statusCode).toBe(200);
  });

  it("makes idempotent creates crash/retry-safe at the database resource identity level", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" } });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    const key = "test-create-retry-1";
    const first = await createAssistant(app, cookie, { name: "Exactly Once" }, { "idempotency-key": key });
    const second = await createAssistant(app, cookie, { name: "Exactly Once" }, { "idempotency-key": key });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(json<any>(second).id).toBe(json<any>(first).id);

    const reused = await createAssistant(app, cookie, { name: "Different request" }, { "idempotency-key": key });
    expect(reused.statusCode).toBe(409);
    expect(json<any>(reused).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("persists folder placement; deleting a folder atomically unfiles rather than deleting its assistants", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" } });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    const folderResponse = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/assistant-folders", headers: { cookie }, payload: { name: "Sales" } });
    expect(folderResponse.statusCode).toBe(201);
    const folder = json<any>(folderResponse);

    const duplicateCase = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/assistant-folders", headers: { cookie }, payload: { name: " sales " } });
    expect(duplicateCase.statusCode).toBe(409);

    const created = await createAssistant(app, cookie, { name: "Foldered", folderId: folder.id });
    const assistant = json<any>(created);
    expect(assistant.folderId).toBe(folder.id);

    const removed = await app.getHttpAdapter().getInstance().inject({ method: "DELETE", url: `/dashboard/v1/assistant-folders/${folder.id}`, headers: { cookie } });
    expect(removed.statusCode).toBe(204);
    const fetched = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie } });
    expect(fetched.statusCode).toBe(200);
    expect(json<any>(fetched).folderId).toBeNull();
  });

  it("isolates tenants even when another tenant knows an assistant or folder id", async () => {
    const orgB = await signup(app, "owner-b@example.com", "Org B");
    const loginA = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" } });
    const cookieA = sessionCookie(loginA.headers["set-cookie"]);
    const victim = json<any>(await createAssistant(app, cookieA, { name: "Org A Private" }));
    const folderA = json<any>(await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/assistant-folders", headers: { cookie: cookieA }, payload: { name: "Private A" } }));

    const crossRead = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: `/dashboard/v1/assistants/${victim.id}`, headers: { cookie: orgB.cookie } });
    expect(crossRead.statusCode).toBe(404);
    const crossPatch = await app.getHttpAdapter().getInstance().inject({ method: "PATCH", url: `/dashboard/v1/assistants/${victim.id}`, headers: { cookie: orgB.cookie }, payload: { name: "Hijack" } });
    expect(crossPatch.statusCode).toBe(404);
    const crossFolder = await createAssistant(app, orgB.cookie, { name: "Try Foreign Folder", folderId: folderA.id });
    expect(crossFolder.statusCode).toBe(404);
  });

  it("shows API-key secrets exactly once and enforces assistant allowlists on the public API", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" } });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    const allowed = json<any>(await createAssistant(app, cookie, { name: "Allowed" }));
    const denied = json<any>(await createAssistant(app, cookie, { name: "Denied" }));

    const keyResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie },
      payload: { name: "Restricted", scopes: ["assistant:read", "assistant:write"], allowedOrigins: [], allowedAssistants: [allowed.id] },
    });
    expect(keyResponse.statusCode).toBe(201);
    expect(keyResponse.headers["cache-control"]).toContain("no-store");
    const key = json<any>(keyResponse);
    expect(key.token).toMatch(/^ak_live_/);

    const listedKeys = json<any[]>(await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/dashboard/v1/api-keys", headers: { cookie } }));
    expect(listedKeys.find((item) => item.id === key.id)?.token).toBeUndefined();

    const publicList = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/assistant", headers: { authorization: `Bearer ${key.token}` } });
    expect(publicList.statusCode).toBe(200);
    expect(json<any[]>(publicList).map((item) => item.id)).toEqual([allowed.id]);

    const hidden = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: `/assistant/${denied.id}`, headers: { authorization: `Bearer ${key.token}` } });
    expect(hidden.statusCode).toBe(404);

    const restrictedCreate = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/assistant", headers: { authorization: `Bearer ${key.token}` }, payload: { name: "Outside allowlist" } });
    expect(restrictedCreate.statusCode).toBe(403);
  });

  it("enforces configured API-key origins fail-closed and stores canonical browser origins", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" } });
    const cookie = sessionCookie(login.headers["set-cookie"]);

    const created = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie },
      payload: { name: "Origin Restricted", scopes: ["assistant:read"], allowedOrigins: ["https://Example.COM:443"], allowedAssistants: [] },
    });
    expect(created.statusCode).toBe(201);
    const key = json<any>(created);
    expect(key.allowedOrigins).toEqual(["https://example.com"]);

    const matching = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/assistant", headers: { authorization: `Bearer ${key.token}`, origin: "https://example.com" },
    });
    expect(matching.statusCode).toBe(200);

    const missing = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/assistant", headers: { authorization: `Bearer ${key.token}` },
    });
    expect(missing.statusCode).toBe(403);
    expect(json<any>(missing).error.code).toBe("ORIGIN_NOT_ALLOWED");

    const wrong = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/assistant", headers: { authorization: `Bearer ${key.token}`, origin: "https://attacker.example" },
    });
    expect(wrong.statusCode).toBe(403);
    expect(json<any>(wrong).error.code).toBe("ORIGIN_NOT_ALLOWED");

    const malformed = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie },
      payload: { name: "Malformed Origin", scopes: ["assistant:read"], allowedOrigins: ["https://example.com/path"], allowedAssistants: [] },
    });
    expect(malformed.statusCode).toBe(422);
  });

  it("rejects nonsensical self-reorder targets without mutating the assistant", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" } });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    const assistant = json<any>(await createAssistant(app, cookie, { name: "Do Not Self Move" }));

    const moved = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${assistant.id}/move`,
      headers: { cookie },
      payload: { folderId: null, beforeAssistantId: assistant.id },
    });
    expect(moved.statusCode).toBe(422);

    const fetched = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie } });
    expect(fetched.statusCode).toBe(200);
    expect(json<any>(fetched).folderId).toBeNull();
  });

  it("requires the current revision when explicitly clearing an encrypted server secret", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" } });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    const created = await createAssistant(app, cookie, { runtimeServer: { url: "https://example.com/hooks" }, advanced: { serverUrlSecret: "rotate-me" } });
    const assistant = json<any>(created);
    const staleEtag = created.headers.etag as string;

    const update = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie, "if-match": staleEtag }, payload: { name: "Revision advanced" },
    });
    expect(update.statusCode).toBe(200);

    const staleClear = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/assistants/${assistant.id}/advanced/server-url-secret`, headers: { cookie, "if-match": staleEtag },
    });
    expect(staleClear.statusCode).toBe(412);

    const currentEtag = update.headers.etag as string;
    const cleared = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/assistants/${assistant.id}/advanced/server-url-secret`, headers: { cookie, "if-match": currentEtag },
    });
    expect(cleared.statusCode).toBe(200);
    expect(json<any>(cleared).advanced.serverUrlSecret).toBe("");
  });

  it("serializes concurrent creates into a contiguous server-owned order", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" } });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    const created = await Promise.all(Array.from({ length: 8 }, (_, index) => createAssistant(app, cookie, { name: `Concurrent ${index}` })));
    expect(created.every((response) => response.statusCode === 201)).toBe(true);
    const ids = created.map((response) => json<any>(response).id);

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const rows = await sql<{ id: string; position: number }[]>`
        SELECT id, position
        FROM assistants
        WHERE id IN ${sql(ids)} AND deleted_at IS NULL
        ORDER BY position ASC
      `;
      expect(rows).toHaveLength(8);
      expect(new Set(rows.map((row) => row.position)).size).toBe(8);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("duplicates assistant configuration in the same folder but rotates resource/tool identities", async () => {
    const login = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/auth/login", payload: { email: "owner-a@example.com", password: "correct-horse-battery-staple" } });
    const cookie = sessionCookie(login.headers["set-cookie"]);
    const source = json<any>(await createAssistant(app, cookie, { name: "Copy Source", tools: [{ id: "client-tool", type: "endCall", name: "End Call", description: "Ends", enabled: true }] }));
    const duplicate = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: `/dashboard/v1/assistants/${source.id}/duplicate`, headers: { cookie, "idempotency-key": "duplicate-source-1" } });
    expect(duplicate.statusCode).toBe(201);
    const copy = json<any>(duplicate);
    expect(copy.id).not.toBe(source.id);
    expect(copy.name).toBe("Copy Source (Copy)");
    expect(copy.version).toBe("v1");
    expect(copy.tools[0].id).not.toBe(source.tools[0].id);
    expect(copy.model).toEqual(source.model);
  });
});
