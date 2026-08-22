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

async function createTool(app: NestFastifyApplication, cookie: string, name: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/tools", headers: { cookie }, payload: { name, apiType: "function" },
  });
  expect(response.statusCode).toBe(201);
  return response;
}

async function patchTool(app: NestFastifyApplication, cookie: string, toolId: string, etag: string, payload: unknown): Promise<any> {
  return app.getHttpAdapter().getInstance().inject({
    method: "PATCH", url: `/dashboard/v1/tools/${toolId}`, headers: { cookie, "if-match": etag }, payload: payload as any,
  });
}

async function publishTool(app: NestFastifyApplication, cookie: string, toolId: string, etag: string, payload: unknown = {}): Promise<any> {
  return app.getHttpAdapter().getInstance().inject({
    method: "POST", url: `/dashboard/v1/tools/${toolId}/publish`, headers: { cookie, "if-match": etag }, payload: payload as any,
  });
}

describe.sequential("tool versioning and secret-preserving restore", () => {
  let app: NestFastifyApplication;
  let ownerCookie: string;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    ownerCookie = (await signup(app, "tool-version-owner@example.com", "Tool Version Org")).cookie;
  });

  afterAll(async () => {
    await app?.close();
  });

  it("publishes immutable numbered history while keeping HTTP header plaintext out of snapshot JSON", async () => {
    const created = await createTool(app, ownerCookie, "versioned_function");
    const tool = json<any>(created);
    const firstHeaderSecret = "Bearer old-secret-never-in-json";
    const edited = await patchTool(app, ownerCookie, tool.id, created.headers.etag as string, {
      fn: { serverUrl: "https://hooks.example.com/tool", headers: [{ name: "Authorization", value: firstHeaderSecret }] },
    });
    expect(edited.statusCode).toBe(200);
    expect(json<any>(edited).draft).toBe(true);

    const publishedV1 = await publishTool(app, ownerCookie, tool.id, edited.headers.etag as string, {
      name: "First production version", description: "Initial secret-bearing configuration",
    });
    expect(publishedV1.statusCode).toBe(200);
    expect(publishedV1.headers.etag).toBe('"3"');
    expect(json<any>(publishedV1)).toMatchObject({ draft: false, version: "v1" });

    const list = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    });
    expect(list.statusCode).toBe(200);
    const versions = json<any[]>(list);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ versionNumber: 1, label: "v1", name: "First production version", current: true });

    const detailResponse = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions/${versions[0].id}`, headers: { cookie: ownerCookie },
    });
    expect(detailResponse.statusCode).toBe(200);
    const detail = json<any>(detailResponse);
    expect(detail.snapshot.document.fn.credential).toBe("none");
    expect(detail.snapshot.document.fn.headers).toEqual([]);
    expect(detail.snapshot.headers).toHaveLength(1);
    expect(detail.snapshot.headers[0]).toMatchObject({ name: "Authorization" });
    expect(detail.snapshot.headers[0]).not.toHaveProperty("value");
    expect(detail.snapshot.headers[0].encryptedValueHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(detail)).not.toContain(firstHeaderSecret);

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const [stored] = await sql<{ value_ciphertext: string; snapshot_text: string }[]>`
        SELECT h.value_ciphertext, v.snapshot::text snapshot_text
        FROM tool_versions v
        JOIN tool_version_http_headers h ON h.version_id = v.id
        WHERE v.id = ${versions[0].id}
      `;
      expect(stored?.value_ciphertext).toBeTruthy();
      expect(stored?.value_ciphertext).not.toBe(firstHeaderSecret);
      expect(stored?.snapshot_text).not.toContain(firstHeaderSecret);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("restore loads history into a draft, preserves the current published pointer, then publish creates the next version", async () => {
    const created = await createTool(app, ownerCookie, "restore_function");
    const tool = json<any>(created);
    const v1Edit = await patchTool(app, ownerCookie, tool.id, created.headers.etag as string, {
      description: "v1 description",
      fn: { serverUrl: "https://hooks.example.com/v1", headers: [{ name: "X-Secret", value: "secret-v1" }] },
    });
    const v1 = await publishTool(app, ownerCookie, tool.id, v1Edit.headers.etag as string);
    expect(v1.statusCode).toBe(200);

    const v2Edit = await patchTool(app, ownerCookie, tool.id, v1.headers.etag as string, {
      description: "v2 description",
      fn: { serverUrl: "https://hooks.example.com/v2", headers: [{ name: "X-Secret", value: "secret-v2" }] },
    });
    const v2HeaderId = json<any>(v2Edit).fn.headers[0].id;
    const v2 = await publishTool(app, ownerCookie, tool.id, v2Edit.headers.etag as string);
    expect(json<any>(v2)).toMatchObject({ version: "v2", draft: false, description: "v2 description" });

    const historyBefore = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    const version1 = historyBefore.find((version) => version.versionNumber === 1);
    expect(version1).toBeTruthy();
    expect(historyBefore.find((version) => version.versionNumber === 2)?.current).toBe(true);

    const staleRestore = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/versions/${version1.id}/restore`,
      headers: { cookie: ownerCookie, "if-match": v1.headers.etag as string },
    });
    expect(staleRestore.statusCode).toBe(412);

    const restored = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/versions/${version1.id}/restore`,
      headers: { cookie: ownerCookie, "if-match": v2.headers.etag as string },
    });
    expect(restored.statusCode).toBe(200);
    const restoredTool = json<any>(restored);
    expect(restoredTool).toMatchObject({ version: "v2", draft: true, description: "v1 description" });
    expect(restoredTool.fn.serverUrl).toBe("https://hooks.example.com/v1");
    expect(restoredTool.fn.headers[0].value).toBe("secret-v1");
    expect(restoredTool.fn.headers[0].id).toMatch(/^tlp_/);
    expect(restoredTool.fn.headers[0].id).not.toBe(v2HeaderId);

    const historyDuringDraft = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    expect(historyDuringDraft).toHaveLength(2);
    expect(historyDuringDraft.find((version) => version.versionNumber === 2)?.current).toBe(true);

    const v3 = await publishTool(app, ownerCookie, tool.id, restored.headers.etag as string, { name: "Rollback to v1 behavior" });
    expect(v3.statusCode).toBe(200);
    expect(json<any>(v3)).toMatchObject({ version: "v3", draft: false, description: "v1 description" });
    const v3Etag = v3.headers.etag as string;

    const repeated = await publishTool(app, ownerCookie, tool.id, v3Etag);
    expect(repeated.statusCode).toBe(200);
    expect(repeated.headers.etag).toBe(v3Etag);
    const historyAfter = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    expect(historyAfter).toHaveLength(3);
    expect(historyAfter[0]).toMatchObject({ versionNumber: 3, current: true, name: "Rollback to v1 behavior" });
  });

  it("fails restore atomically when a historical credential dependency has been removed", async () => {
    const credentialResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie: ownerCookie }, payload: {
        name: "Historical OAuth", tokenUrl: "https://identity.example.com/token", clientId: "historical", clientSecret: "credential-secret", scope: "read",
      },
    });
    expect(credentialResponse.statusCode).toBe(201);
    const credential = json<any>(credentialResponse);
    const created = await createTool(app, ownerCookie, "credential_history_tool");
    const tool = json<any>(created);
    const attached = await patchTool(app, ownerCookie, tool.id, created.headers.etag as string, { fn: { credential: credential.id } });
    const v1 = await publishTool(app, ownerCookie, tool.id, attached.headers.etag as string);
    expect(v1.statusCode).toBe(200);
    const history = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    const v1Id = history[0].id;

    const detached = await patchTool(app, ownerCookie, tool.id, v1.headers.etag as string, { fn: { credential: "none" } });
    const v2 = await publishTool(app, ownerCookie, tool.id, detached.headers.etag as string);
    const deleted = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/credentials/${credential.id}`, headers: { cookie: ownerCookie },
    });
    expect(deleted.statusCode).toBe(204);

    const restore = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/versions/${v1Id}/restore`,
      headers: { cookie: ownerCookie, "if-match": v2.headers.etag as string },
    });
    expect(restore.statusCode).toBe(409);
    expect(json<any>(restore).error).toMatchObject({ code: "TOOL_VERSION_DEPENDENCY_MISSING" });
    expect(json<any>(restore).error.details).toMatchObject({ dependency: "credential" });

    const unchanged = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}`, headers: { cookie: ownerCookie },
    });
    expect(unchanged.headers.etag).toBe(v2.headers.etag);
    expect(json<any>(unchanged)).toMatchObject({ version: "v2", draft: false });
  });

  it("enforces tenant isolation and database immutability for version content and secret envelopes", async () => {
    const created = await createTool(app, ownerCookie, "immutable_history_tool");
    const tool = json<any>(created);
    const edited = await patchTool(app, ownerCookie, tool.id, created.headers.etag as string, {
      fn: { serverUrl: "https://hooks.example.com/immutable", headers: [{ name: "X-Immutable", value: "immutable-secret" }] },
    });
    await publishTool(app, ownerCookie, tool.id, edited.headers.etag as string);
    const versions = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    const versionId = versions[0].id;

    const other = await signup(app, "tool-version-other@example.com", "Other Tool Version Org");
    const crossTenant = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions/${versionId}`, headers: { cookie: other.cookie },
    });
    expect(crossTenant.statusCode).toBe(404);

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      await expect(sql`UPDATE tool_versions SET snapshot_hash = ${"0".repeat(64)} WHERE id = ${versionId}`)
        .rejects.toMatchObject({ code: "23514" });
      const [header] = await sql<{ id: string }[]>`SELECT id FROM tool_version_http_headers WHERE version_id = ${versionId} LIMIT 1`;
      expect(header?.id).toBeTruthy();
      await expect(sql`UPDATE tool_version_http_headers SET name = 'X-Rewritten' WHERE id = ${header!.id}`)
        .rejects.toMatchObject({ code: "23514" });
    } finally {
      await sql.end({ timeout: 2 });
    }
  });
});
