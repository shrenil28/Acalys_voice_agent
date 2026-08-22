import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

describe.sequential("Public Assistant reusable Tool references", () => {
  let app: NestFastifyApplication;
  let cookie = "";
  let apiToken = "";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const signup = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/auth/signup",
      payload: {
        email: "public-toolrefs-owner@example.com",
        password: "correct-horse-battery-staple",
        organizationName: "Public ToolRefs Org",
      },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);

    const keyResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/api-keys",
      headers: { cookie },
      payload: {
        name: "Public compatibility test",
        scopes: ["assistant:read", "assistant:write"],
        allowedOrigins: [],
        allowedAssistants: [],
      },
    });
    expect(keyResponse.statusCode).toBe(201);
    apiToken = json<any>(keyResponse).token;
  });

  afterAll(async () => {
    await app?.close();
  });

  async function createTool(name: string) {
    const created = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/tools",
      headers: { cookie },
      payload: { name, apiType: "function" },
    });
    expect(created.statusCode).toBe(201);
    return created;
  }

  async function publishTool(toolId: string, etag: string) {
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/tools/${toolId}/publish`,
      headers: { cookie, "if-match": etag },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    return response;
  }

  async function makeVersion2(toolId: string, etag: string) {
    const patched = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/tools/${toolId}`,
      headers: { cookie, "if-match": etag },
      payload: { description: "second published tool version" },
    });
    expect(patched.statusCode).toBe(200);
    return publishTool(toolId, patched.headers.etag as string);
  }

  it("creates and returns Latest + pinned Tool selections in Vapi-compatible model fields", async () => {
    const latestCreated = await createTool("public_latest_tool");
    const latestTool = json<any>(latestCreated);
    const latestV1 = await publishTool(latestTool.id, latestCreated.headers.etag as string);

    const pinnedCreated = await createTool("public_pinned_tool");
    const pinnedTool = json<any>(pinnedCreated);
    await publishTool(pinnedTool.id, pinnedCreated.headers.etag as string);

    const created = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/assistant",
      headers: { authorization: `Bearer ${apiToken}`, "idempotency-key": "public-assistant-toolrefs-create-1" },
      payload: {
        name: "Public refs assistant",
        model: {
          toolIds: [latestTool.id],
          toolRefs: [{ toolId: pinnedTool.id, version: "v1" }],
        },
      },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);
    expect(assistant.latestVersion).toBeNull();
    expect(assistant.model.toolIds).toEqual([latestTool.id, pinnedTool.id]);
    expect(assistant.model.toolRefs).toEqual([
      { toolId: latestTool.id },
      { toolId: pinnedTool.id, version: "v1" },
    ]);

    const publishedAssistant = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: {},
    });
    expect(publishedAssistant.statusCode).toBe(200);
    expect(json<any>(publishedAssistant).version.label).toBe("v1");

    const publicAfterPublish = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/assistant/${assistant.id}`,
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(publicAfterPublish.statusCode).toBe(200);
    expect(json<any>(publicAfterPublish).latestVersion).toBe("v1");

    await makeVersion2(latestTool.id, latestV1.headers.etag as string);
    const fetched = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/assistant/${assistant.id}`,
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(fetched.statusCode).toBe(200);
    expect(json<any>(fetched).model.toolRefs).toEqual([
      { toolId: latestTool.id },
      { toolId: pinnedTool.id, version: "v1" },
    ]);

    const dashboardBindings = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/assistants/${assistant.id}/tool-bindings`,
      headers: { cookie },
    });
    expect(dashboardBindings.statusCode).toBe(200);
    expect(json<any[]>(dashboardBindings)).toEqual([
      expect.objectContaining({ toolId: latestTool.id, versionMode: "latest", resolvedVersionLabel: "v2" }),
      expect.objectContaining({ toolId: pinnedTool.id, versionMode: "pinned", resolvedVersionLabel: "v1" }),
    ]);
  });

  it("preserves bindings when tool fields are omitted and clears only on explicit empty selection", async () => {
    const toolCreated = await createTool("public_preserve_tool");
    const tool = json<any>(toolCreated);
    await publishTool(tool.id, toolCreated.headers.etag as string);

    const created = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/assistant",
      headers: { authorization: `Bearer ${apiToken}` },
      payload: { name: "Preserve refs", model: { toolRefs: [{ toolId: tool.id }] } },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);

    const renamed = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/assistant/${assistant.id}`,
      headers: { authorization: `Bearer ${apiToken}`, "if-match": created.headers.etag as string },
      payload: { name: "Preserve refs renamed" },
    });
    expect(renamed.statusCode).toBe(200);
    expect(json<any>(renamed).model.toolRefs).toEqual([{ toolId: tool.id }]);

    const cleared = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/assistant/${assistant.id}`,
      headers: { authorization: `Bearer ${apiToken}`, "if-match": renamed.headers.etag as string },
      payload: { model: { toolRefs: [] } },
    });
    expect(cleared.statusCode).toBe(200);
    expect(json<any>(cleared).model.toolIds).toEqual([]);
    expect(json<any>(cleared).model.toolRefs).toEqual([]);
  });

  it("rolls back the whole PATCH when a pinned version label is invalid", async () => {
    const toolCreated = await createTool("public_atomic_invalid_pin_tool");
    const tool = json<any>(toolCreated);
    await publishTool(tool.id, toolCreated.headers.etag as string);

    const created = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/assistant",
      headers: { authorization: `Bearer ${apiToken}` },
      payload: { name: "Atomic original" },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);

    const failed = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/assistant/${assistant.id}`,
      headers: { authorization: `Bearer ${apiToken}`, "if-match": created.headers.etag as string },
      payload: {
        name: "Must not commit",
        model: { toolRefs: [{ toolId: tool.id, version: "v999" }] },
      },
    });
    expect(failed.statusCode).toBe(422);

    const fetched = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/assistant/${assistant.id}`,
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(fetched.statusCode).toBe(200);
    expect(json<any>(fetched)).toMatchObject({ name: "Atomic original", model: { toolIds: [], toolRefs: [] } });
    expect(fetched.headers.etag).toBe(created.headers.etag);
  });

  it("rolls back public Assistant creation when a referenced Tool is unpublished", async () => {
    const unpublishedCreated = await createTool("public_unpublished_dependency");
    const unpublished = json<any>(unpublishedCreated);

    const rejected = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/assistant",
      headers: { authorization: `Bearer ${apiToken}` },
      payload: {
        name: "Must rollback entirely",
        model: { toolRefs: [{ toolId: unpublished.id }] },
      },
    });
    expect(rejected.statusCode).toBe(409);
    expect(json<any>(rejected).error.code).toBe("TOOL_NOT_PUBLISHED");

    const listed = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: "/assistant?search=Must%20rollback%20entirely",
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(listed.statusCode).toBe(200);
    expect(json<any[]>(listed)).toEqual([]);
  });
});
