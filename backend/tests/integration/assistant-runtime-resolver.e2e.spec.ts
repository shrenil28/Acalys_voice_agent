import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { AssistantRuntimeResolver } from "../../src/modules/assistants/assistant-runtime-resolver.service.js";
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

async function createAssistant(app: NestFastifyApplication, cookie: string, payload: Record<string, unknown>) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload,
  });
  expect(response.statusCode).toBe(201);
  return response;
}

async function patchAssistant(app: NestFastifyApplication, cookie: string, assistantId: string, etag: string, payload: Record<string, unknown>) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie, "if-match": etag }, payload,
  });
  expect(response.statusCode).toBe(200);
  return response;
}

async function publishAssistant(app: NestFastifyApplication, cookie: string, assistantId: string, etag: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`, headers: { cookie, "if-match": etag }, payload: {},
  });
  expect(response.statusCode).toBe(200);
  return response;
}

async function createTool(app: NestFastifyApplication, cookie: string, name: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/tools", headers: { cookie }, payload: { name, apiType: "function" },
  });
  expect(response.statusCode).toBe(201);
  return response;
}

async function patchTool(app: NestFastifyApplication, cookie: string, toolId: string, etag: string, payload: Record<string, unknown>) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "PATCH", url: `/dashboard/v1/tools/${toolId}`, headers: { cookie, "if-match": etag }, payload,
  });
  expect(response.statusCode).toBe(200);
  return response;
}

async function publishTool(app: NestFastifyApplication, cookie: string, toolId: string, etag: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: `/dashboard/v1/tools/${toolId}/publish`, headers: { cookie, "if-match": etag }, payload: {},
  });
  expect(response.statusCode).toBe(200);
  return response;
}

async function toolVersionId(app: NestFastifyApplication, cookie: string, toolId: string, label: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "GET", url: `/dashboard/v1/tools/${toolId}/versions`, headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
  const version = json<any[]>(response).find((item) => item.label === label);
  expect(version).toBeTruthy();
  return version.id as string;
}

async function replaceBindings(app: NestFastifyApplication, cookie: string, assistantId: string, etag: string, bindings: unknown[]) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "PUT",
    url: `/dashboard/v1/assistants/${assistantId}/tool-bindings`,
    headers: { cookie, "if-match": etag },
    payload: { bindings },
  });
  expect(response.statusCode).toBe(200);
  return response;
}

describe.sequential("Assistant runtime published-version resolver", () => {
  let app: NestFastifyApplication;
  let resolver: AssistantRuntimeResolver;
  let ownerCookie = "";
  let ownerOrgId = "";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    resolver = app.get(AssistantRuntimeResolver);
    const owner = await signup(app, "runtime-owner@example.com", "Runtime Resolver Org");
    ownerCookie = owner.cookie;
    ownerOrgId = owner.body.organization.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  it("refuses unpublished Assistants and does not treat an unpublished manual checkpoint as callable", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Not live yet" });
    const assistant = json<any>(created);

    await expect(resolver.resolve(ownerOrgId, assistant.id, { source: "outbound" })).rejects.toMatchObject({
      statusCode: 409,
      code: "ASSISTANT_NOT_PUBLISHED",
    });

    const checkpoint = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${assistant.id}/versions`,
      headers: { cookie: ownerCookie },
      payload: { name: "Checkpoint only" },
    });
    expect(checkpoint.statusCode).toBe(201);
    expect(json<any>(checkpoint).label).toBe("v1");

    await expect(resolver.resolve(ownerOrgId, assistant.id, { source: "outbound", assistantVersion: "v1" })).rejects.toMatchObject({
      statusCode: 404,
      code: "ASSISTANT_VERSION_NOT_FOUND",
    });
  });

  it("uses only published Assistant bytes: drafts stay private, omitted version follows current, and explicit version stays historical", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Published v1", model: { systemPrompt: "runtime-v1" } });
    const assistant = json<any>(created);
    const publishedV1 = await publishAssistant(app, ownerCookie, assistant.id, created.headers.etag as string);
    expect(json<any>(publishedV1).version.label).toBe("v1");

    const draftV2 = await patchAssistant(app, ownerCookie, assistant.id, publishedV1.headers.etag as string, {
      name: "Private draft v2",
      model: { systemPrompt: "runtime-v2-draft" },
    });

    const whileDraftExists = await resolver.resolve(ownerOrgId, assistant.id, { source: "web" });
    expect(whileDraftExists).toMatchObject({ assistantVersion: "v1", selectedBy: "current" });
    expect(whileDraftExists.snapshot).toMatchObject({ name: "Published v1", model: { systemPrompt: "runtime-v1" } });

    const publishedV2 = await publishAssistant(app, ownerCookie, assistant.id, draftV2.headers.etag as string);
    expect(json<any>(publishedV2).version.label).toBe("v2");

    const current = await resolver.resolve(ownerOrgId, assistant.id, { source: "outbound" });
    expect(current).toMatchObject({ assistantVersion: "v2", selectedBy: "current" });
    expect(current.snapshot).toMatchObject({ name: "Private draft v2", model: { systemPrompt: "runtime-v2-draft" } });

    const pinnedV1 = await resolver.resolve(ownerOrgId, assistant.id, { source: "outbound", assistantVersion: "v1" });
    expect(pinnedV1).toMatchObject({ assistantVersion: "v1", selectedBy: "explicit" });
    expect(pinnedV1.snapshot).toMatchObject({ name: "Published v1", model: { systemPrompt: "runtime-v1" } });
  });

  it("resolves Tool Latest at call-start while keeping pinned Tool versions fixed, even for a historical Assistant version", async () => {
    const latestCreated = await createTool(app, ownerCookie, "runtime_latest_tool");
    const latestTool = json<any>(latestCreated);
    const latestV1 = await publishTool(app, ownerCookie, latestTool.id, latestCreated.headers.etag as string);

    const pinnedCreated = await createTool(app, ownerCookie, "runtime_pinned_tool");
    const pinnedTool = json<any>(pinnedCreated);
    const pinnedV1 = await publishTool(app, ownerCookie, pinnedTool.id, pinnedCreated.headers.etag as string);
    const pinnedV1Id = await toolVersionId(app, ownerCookie, pinnedTool.id, "v1");

    const assistantCreated = await createAssistant(app, ownerCookie, { name: "Tool runtime assistant" });
    const assistant = json<any>(assistantCreated);
    const withBindings = await replaceBindings(app, ownerCookie, assistant.id, assistantCreated.headers.etag as string, [
      { toolId: latestTool.id, versionMode: "latest", toolVersionId: null },
      { toolId: pinnedTool.id, versionMode: "pinned", toolVersionId: pinnedV1Id },
    ]);
    const assistantV1 = await publishAssistant(app, ownerCookie, assistant.id, withBindings.headers.etag as string);
    expect(json<any>(assistantV1).version.label).toBe("v1");

    const latestDraftV2 = await patchTool(app, ownerCookie, latestTool.id, latestV1.headers.etag as string, { description: "latest tool v2" });
    await publishTool(app, ownerCookie, latestTool.id, latestDraftV2.headers.etag as string);
    const pinnedDraftV2 = await patchTool(app, ownerCookie, pinnedTool.id, pinnedV1.headers.etag as string, { description: "pinned tool v2" });
    await publishTool(app, ownerCookie, pinnedTool.id, pinnedDraftV2.headers.etag as string);

    const runtime = await resolver.resolve(ownerOrgId, assistant.id, { source: "outbound", assistantVersion: "v1" });
    expect(runtime.reusableTools).toHaveLength(2);
    expect(runtime.reusableTools[0]).toMatchObject({
      toolId: latestTool.id,
      versionMode: "latest",
      pinnedVersionId: null,
      versionLabel: "v2",
    });
    expect(runtime.reusableTools[1]).toMatchObject({
      toolId: pinnedTool.id,
      versionMode: "pinned",
      pinnedVersionId: pinnedV1Id,
      versionLabel: "v1",
    });
  });

  it("keeps unpublished secret replacement out of runtime and applies it only when the draft is published", async () => {
    const created = await createAssistant(app, ownerCookie, {
      name: "Runtime secret isolation",
      // The runtime destination moved out of `advanced` into the Runtime Server model; the
      // signing secret deliberately stayed put, because it is current-config secret
      // material rather than versioned configuration.
      runtimeServer: { url: "https://example.com/hook" },
      advanced: { serverUrlSecret: "live-secret-v1" },
    });
    const assistant = json<any>(created);
    const publishedV1 = await publishAssistant(app, ownerCookie, assistant.id, created.headers.etag as string);

    const draft = await patchAssistant(app, ownerCookie, assistant.id, publishedV1.headers.etag as string, {
      advanced: { serverUrlSecret: "private-secret-v2" },
    });
    const beforePublish = await resolver.resolve(ownerOrgId, assistant.id, { source: "outbound" });
    expect(beforePublish.operational.serverUrlSecret).toBe("live-secret-v1");

    await publishAssistant(app, ownerCookie, assistant.id, draft.headers.etag as string);
    const afterPublish = await resolver.resolve(ownerOrgId, assistant.id, { source: "outbound" });
    expect(afterPublish.operational.serverUrlSecret).toBe("private-secret-v2");
  });

  it("rejects inbound version pinning and tenant-crossing Assistant access", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Inbound current only" });
    const assistant = json<any>(created);
    await publishAssistant(app, ownerCookie, assistant.id, created.headers.etag as string);

    await expect(resolver.resolve(ownerOrgId, assistant.id, { source: "inbound", assistantVersion: "v1" })).rejects.toMatchObject({
      statusCode: 422,
      code: "VALIDATION_ERROR",
    });

    const other = await signup(app, "runtime-other@example.com", "Other Runtime Org");
    await expect(resolver.resolve(other.body.organization.id, assistant.id, { source: "outbound" })).rejects.toMatchObject({
      statusCode: 404,
      code: "ASSISTANT_NOT_FOUND",
    });
  });
});
