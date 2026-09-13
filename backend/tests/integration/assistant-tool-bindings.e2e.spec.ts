import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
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

async function login(app: NestFastifyApplication, email: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/login",
    payload: { email, password: "correct-horse-battery-staple" },
  });
  expect(response.statusCode).toBe(200);
  return sessionCookie(response.headers["set-cookie"]);
}

async function makeSameOrgEditor(ownerOrgId: string, app: NestFastifyApplication) {
  const created = await signup(app, "assistant-tool-editor@example.com", "Temporary Tool Binding Editor Org");
  const userId = created.body.user.id as string;
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  const sql = postgres(url, { max: 1, prepare: false });
  try {
    await sql`
      INSERT INTO organization_memberships (org_id, user_id, role, created_at, updated_at)
      VALUES (${ownerOrgId}, ${userId}, 'editor', '2000-01-01T00:00:00Z', now())
      ON CONFLICT (org_id, user_id) DO NOTHING
    `;
  } finally {
    await sql.end({ timeout: 2 });
  }
  return login(app, "assistant-tool-editor@example.com");
}

async function createTool(app: NestFastifyApplication, cookie: string, name: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/tools", headers: { cookie }, payload: { name, apiType: "function" },
  });
  expect(response.statusCode).toBe(201);
  return response;
}

async function publishTool(app: NestFastifyApplication, cookie: string, toolId: string, etag: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: `/dashboard/v1/tools/${toolId}/publish`, headers: { cookie, "if-match": etag }, payload: {},
  });
  expect(response.statusCode).toBe(200);
  return response;
}

async function patchTool(app: NestFastifyApplication, cookie: string, toolId: string, etag: string, description: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "PATCH", url: `/dashboard/v1/tools/${toolId}`, headers: { cookie, "if-match": etag }, payload: { description },
  });
  expect(response.statusCode).toBe(200);
  return response;
}

async function createAssistant(app: NestFastifyApplication, cookie: string, name: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
  });
  expect(response.statusCode).toBe(201);
  return response;
}

async function getBindings(app: NestFastifyApplication, cookie: string, assistantId: string) {
  return app.getHttpAdapter().getInstance().inject({
    method: "GET", url: `/dashboard/v1/assistants/${assistantId}/tool-bindings`, headers: { cookie },
  });
}

async function replaceBindings(app: NestFastifyApplication, cookie: string, assistantId: string, etag: string, bindings: unknown[]) {
  return app.getHttpAdapter().getInstance().inject({
    method: "PUT",
    url: `/dashboard/v1/assistants/${assistantId}/tool-bindings`,
    headers: { cookie, "if-match": etag },
    payload: { bindings },
  });
}

describe.sequential("Assistant reusable Tool bindings", () => {
  let app: NestFastifyApplication;
  let ownerCookie = "";
  let editorCookie = "";
  let orgId = "";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "assistant-tool-owner@example.com", "Assistant Tool Binding Org");
    ownerCookie = owner.cookie;
    orgId = owner.body.organization.id;
    editorCookie = await makeSameOrgEditor(orgId, app);
  });

  afterAll(async () => {
    await app?.close();
  });

  it("rejects unpublished Tools and exposes latestVersion only after first publish", async () => {
    const toolResponse = await createTool(app, ownerCookie, "unpublished_binding_target");
    const tool = json<any>(toolResponse);
    expect(tool.latestVersion).toBeNull();

    const assistantResponse = await createAssistant(app, ownerCookie, "Unpublished dependency assistant");
    const assistant = json<any>(assistantResponse);
    const rejected = await replaceBindings(app, ownerCookie, assistant.id, assistantResponse.headers.etag as string, [
      { toolId: tool.id, versionMode: "latest", toolVersionId: null },
    ]);
    expect(rejected.statusCode).toBe(409);
    expect(json<any>(rejected).error.code).toBe("TOOL_NOT_PUBLISHED");

    const published = await publishTool(app, ownerCookie, tool.id, toolResponse.headers.etag as string);
    expect(json<any>(published)).toMatchObject({ latestVersion: "v1", version: "v1" });
  });

  it("resolves Latest dynamically while a pinned binding remains on its numbered version", async () => {
    const latestToolCreated = await createTool(app, ownerCookie, "latest_target");
    const latestTool = json<any>(latestToolCreated);
    const latestV1 = await publishTool(app, ownerCookie, latestTool.id, latestToolCreated.headers.etag as string);

    const pinnedToolCreated = await createTool(app, ownerCookie, "pinned_target");
    const pinnedTool = json<any>(pinnedToolCreated);
    const pinnedV1 = await publishTool(app, ownerCookie, pinnedTool.id, pinnedToolCreated.headers.etag as string);
    const pinnedHistory = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${pinnedTool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    const pinnedV1Id = pinnedHistory.find((version) => version.label === "v1")?.id as string;

    const assistantResponse = await createAssistant(app, ownerCookie, "Version selection assistant");
    const assistant = json<any>(assistantResponse);
    const saved = await replaceBindings(app, ownerCookie, assistant.id, assistantResponse.headers.etag as string, [
      { toolId: latestTool.id, versionMode: "latest", toolVersionId: null },
      { toolId: pinnedTool.id, versionMode: "pinned", toolVersionId: pinnedV1Id },
    ]);
    expect(saved.statusCode).toBe(200);
    const before = json<any[]>(saved);
    expect(before[0]).toMatchObject({ toolId: latestTool.id, versionMode: "latest", toolVersionId: null, resolvedVersionLabel: "v1" });
    expect(before[1]).toMatchObject({ toolId: pinnedTool.id, versionMode: "pinned", toolVersionId: pinnedV1Id, resolvedVersionLabel: "v1" });

    const latestDraft = await patchTool(app, ownerCookie, latestTool.id, latestV1.headers.etag as string, "latest v2");
    const latestV2 = await publishTool(app, ownerCookie, latestTool.id, latestDraft.headers.etag as string);
    expect(json<any>(latestV2).latestVersion).toBe("v2");

    const pinnedDraft = await patchTool(app, ownerCookie, pinnedTool.id, pinnedV1.headers.etag as string, "pinned v2");
    await publishTool(app, ownerCookie, pinnedTool.id, pinnedDraft.headers.etag as string);

    const afterResponse = await getBindings(app, ownerCookie, assistant.id);
    expect(afterResponse.statusCode).toBe(200);
    const after = json<any[]>(afterResponse);
    expect(after[0]).toMatchObject({ versionMode: "latest", resolvedVersionLabel: "v2" });
    expect(after[1]).toMatchObject({ versionMode: "pinned", toolVersionId: pinnedV1Id, resolvedVersionLabel: "v1" });
  });

  it("isolates Tool selections per user and preserves another editor's frozen draft across Publish", async () => {
    const toolACreated = await createTool(app, ownerCookie, "binding_a");
    const toolA = json<any>(toolACreated);
    await publishTool(app, ownerCookie, toolA.id, toolACreated.headers.etag as string);
    const toolBCreated = await createTool(app, ownerCookie, "binding_b");
    const toolB = json<any>(toolBCreated);
    await publishTool(app, ownerCookie, toolB.id, toolBCreated.headers.etag as string);

    const assistantResponse = await createAssistant(app, ownerCookie, "Multi editor binding assistant");
    const assistant = json<any>(assistantResponse);
    const ownerDraft = await replaceBindings(app, ownerCookie, assistant.id, assistantResponse.headers.etag as string, [
      { toolId: toolA.id, versionMode: "latest", toolVersionId: null },
    ]);
    expect(ownerDraft.statusCode).toBe(200);

    const editorBefore = await getBindings(app, editorCookie, assistant.id);
    expect(editorBefore.statusCode).toBe(200);
    expect(json<any[]>(editorBefore)).toEqual([]);
    expect(editorBefore.headers.etag).toBe(assistantResponse.headers.etag);

    const editorDraft = await replaceBindings(app, editorCookie, assistant.id, editorBefore.headers.etag as string, [
      { toolId: toolB.id, versionMode: "latest", toolVersionId: null },
    ]);
    expect(editorDraft.statusCode).toBe(200);

    const ownerPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`, headers: { cookie: ownerCookie, "if-match": ownerDraft.headers.etag as string }, payload: {},
    });
    expect(ownerPublish.statusCode).toBe(200);

    const ownerAfter = await getBindings(app, ownerCookie, assistant.id);
    expect(json<any[]>(ownerAfter).map((binding) => binding.toolId)).toEqual([toolA.id]);
    const editorAfter = await getBindings(app, editorCookie, assistant.id);
    expect(json<any[]>(editorAfter).map((binding) => binding.toolId)).toEqual([toolB.id]);
    expect(editorAfter.headers.etag).toBe(editorDraft.headers.etag);

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const publishedRows = await sql<{ tool_id: string }[]>`
        SELECT tool_id FROM assistant_tool_bindings WHERE org_id = ${orgId} AND assistant_id = ${assistant.id} ORDER BY position
      `;
      expect(publishedRows.map((row) => row.tool_id)).toEqual([toolA.id]);
      const draftRows = await sql<{ tool_id: string }[]>`
        SELECT b.tool_id
        FROM assistant_draft_tool_bindings b
        JOIN assistant_drafts d ON d.id = b.draft_id
        WHERE b.org_id = ${orgId} AND b.assistant_id = ${assistant.id}
        ORDER BY b.position
      `;
      expect(draftRows.map((row) => row.tool_id)).toEqual([toolB.id]);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("persists Tool version selections in Assistant v2 snapshots and restores them as a new current version", async () => {
    const toolCreated = await createTool(app, ownerCookie, "snapshot_pinned_tool");
    const tool = json<any>(toolCreated);
    const toolV1 = await publishTool(app, ownerCookie, tool.id, toolCreated.headers.etag as string);
    const v1History = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    const v1Id = v1History[0].id as string;

    const assistantCreated = await createAssistant(app, ownerCookie, "Snapshot binding assistant");
    const assistant = json<any>(assistantCreated);
    const v1Bindings = await replaceBindings(app, ownerCookie, assistant.id, assistantCreated.headers.etag as string, [
      { toolId: tool.id, versionMode: "pinned", toolVersionId: v1Id },
    ]);
    const publishV1 = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`, headers: { cookie: ownerCookie, "if-match": v1Bindings.headers.etag as string }, payload: {},
    });
    expect(publishV1.statusCode).toBe(200);
    const assistantV1 = json<any>(publishV1).version;

    const toolDraft = await patchTool(app, ownerCookie, tool.id, toolV1.headers.etag as string, "tool v2");
    await publishTool(app, ownerCookie, tool.id, toolDraft.headers.etag as string);

    const currentBindings = await getBindings(app, ownerCookie, assistant.id);
    const latestDraft = await replaceBindings(app, ownerCookie, assistant.id, currentBindings.headers.etag as string, [
      { toolId: tool.id, versionMode: "latest", toolVersionId: null },
    ]);
    const publishV2 = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`, headers: { cookie: ownerCookie, "if-match": latestDraft.headers.etag as string }, payload: {},
    });
    expect(publishV2.statusCode).toBe(200);
    expect(json<any>(publishV2).version.label).toBe("v2");

    const v1DetailResponse = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/versions/${assistantV1.id}`, headers: { cookie: ownerCookie },
    });
    expect(v1DetailResponse.statusCode).toBe(200);
    expect(json<any>(v1DetailResponse).snapshot).toMatchObject({
      schemaVersion: 3,
      reusableTools: [{ toolId: tool.id, versionMode: "pinned", toolVersionId: v1Id }],
    });

    const assistantBeforeRestore = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie: ownerCookie },
    });
    const restore = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${assistant.id}/versions/${assistantV1.id}/restore`,
      headers: { cookie: ownerCookie, "if-match": assistantBeforeRestore.headers.etag as string },
    });
    expect(restore.statusCode).toBe(200);
    expect(json<any>(restore).version).toBe("v3");

    const restoredBindings = await getBindings(app, ownerCookie, assistant.id);
    expect(json<any[]>(restoredBindings)).toMatchObject([
      { toolId: tool.id, versionMode: "pinned", toolVersionId: v1Id, resolvedVersionLabel: "v1" },
    ]);
  });
});
