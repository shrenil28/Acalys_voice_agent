import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

describe.sequential("Public Assistant draft create contract", () => {
  let app: NestFastifyApplication;
  let cookie = "";
  let apiToken = "";
  let orgId = "";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const signup = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/auth/signup",
      payload: {
        email: "public-draft-owner@example.com",
        password: "correct-horse-battery-staple",
        organizationName: "Public Draft Contract Org",
      },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;

    const key = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/api-keys",
      headers: { cookie },
      payload: { name: "draft-api", scopes: ["assistant:read", "assistant:write"] },
    });
    expect(key.statusCode).toBe(201);
    apiToken = json<any>(key).token;
  });

  afterAll(async () => {
    await app?.close();
  });

  async function createAssistant(payload: Record<string, unknown>) {
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/assistant",
      headers: { authorization: `Bearer ${apiToken}` },
      payload,
    });
    expect(response.statusCode).toBe(201);
    return response;
  }

  it("lazily creates a published baseline and forks an API-authored draft from it atomically", async () => {
    const created = await createAssistant({ name: "Unversioned before draft" });
    const assistant = json<any>(created);
    expect(assistant.latestVersion).toBeNull();

    const draftResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/assistant/${assistant.id}/draft`,
      headers: { authorization: `Bearer ${apiToken}` },
      payload: { name: "API private draft" },
    });
    expect(draftResponse.statusCode).toBe(201);
    expect(draftResponse.headers.etag).toBe('"3"');
    const draft = json<any>(draftResponse);
    expect(draft).toMatchObject({
      assistantId: assistant.id,
      orgId,
      baseVersion: "v1",
      createdBy: null,
      name: "API private draft",
    });
    expect(draft.id).toMatch(/^(assistantDraft_|asstd_)/);

    const publicParent = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/assistant/${assistant.id}`,
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(publicParent.statusCode).toBe(200);
    expect(json<any>(publicParent)).toMatchObject({ name: "Unversioned before draft", latestVersion: "v1" });

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const [row] = await sql<{
        user_id: string | null;
        actor_key: string;
        created_by: string | null;
        base_version_label: string | null;
        published_at: Date | null;
        published_by_user_id: string | null;
      }[]>`
        SELECT d.user_id, d.actor_key, d.created_by, d.base_version_label,
               v.published_at, v.published_by_user_id
        FROM assistant_drafts d
        JOIN assistant_versions v ON v.id = d.based_on_version_id
        WHERE d.id = ${draft.id}
      `;
      expect(row).toMatchObject({
        user_id: null,
        created_by: null,
        base_version_label: "v1",
        published_by_user_id: null,
      });
      expect(row?.actor_key).toMatch(/^api:/);
      expect(row?.published_at).toBeTruthy();
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("serializes duplicate API draft creation and returns the existing draft id", async () => {
    const created = await createAssistant({ name: "Duplicate draft guard" });
    const assistant = json<any>(created);
    const first = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/assistant/${assistant.id}/draft`,
      headers: { authorization: `Bearer ${apiToken}` },
      payload: {},
    });
    expect(first.statusCode).toBe(201);
    const firstDraft = json<any>(first);

    const [left, right] = await Promise.all([
      app.getHttpAdapter().getInstance().inject({
        method: "POST", url: `/assistant/${assistant.id}/draft`, headers: { authorization: `Bearer ${apiToken}` }, payload: {},
      }),
      app.getHttpAdapter().getInstance().inject({
        method: "POST", url: `/assistant/${assistant.id}/draft`, headers: { authorization: `Bearer ${apiToken}` }, payload: {},
      }),
    ]);
    for (const response of [left, right]) {
      expect(response.statusCode).toBe(409);
      expect(json<any>(response)).toMatchObject({
        existingDraftId: firstDraft.id,
        error: "ASSISTANT_DRAFT_CONFLICT",
      });
    }
  });

  it("never copies the shared server secret into a draft and encrypts an explicit replacement", async () => {
    const inheritedCreated = await createAssistant({
      name: "Inherited secret",
      runtimeServer: { url: "https://example.com/hook" }, advanced: { serverUrlSecret: "production-secret" },
    });
    const inheritedAssistant = json<any>(inheritedCreated);
    const inheritedDraftResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/assistant/${inheritedAssistant.id}/draft`,
      headers: { authorization: `Bearer ${apiToken}` },
      payload: { name: "No secret copy" },
    });
    expect(inheritedDraftResponse.statusCode).toBe(201);
    expect(json<any>(inheritedDraftResponse).advanced.serverUrlSecret).toBe("");

    const replacementCreated = await createAssistant({ name: "Replacement secret" });
    const replacementAssistant = json<any>(replacementCreated);
    const replacementDraftResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/assistant/${replacementAssistant.id}/draft`,
      headers: { authorization: `Bearer ${apiToken}` },
      payload: { advanced: { serverUrlSecret: "draft-only-replacement" } },
    });
    expect(replacementDraftResponse.statusCode).toBe(201);
    expect(json<any>(replacementDraftResponse).advanced.serverUrlSecret).toBe("");

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const [inherited] = await sql<{ mode: string; secrets: number }[]>`
        SELECT d.server_url_secret_mode mode,
          (SELECT count(*)::int FROM assistant_draft_secrets s WHERE s.draft_id = d.id) secrets
        FROM assistant_drafts d WHERE d.id = ${json<any>(inheritedDraftResponse).id}
      `;
      expect(inherited).toEqual({ mode: "inherit", secrets: 0 });

      const [replacement] = await sql<{ mode: string; ciphertext: string }[]>`
        SELECT d.server_url_secret_mode mode, s.server_url_secret_ciphertext ciphertext
        FROM assistant_drafts d JOIN assistant_draft_secrets s ON s.draft_id = d.id
        WHERE d.id = ${json<any>(replacementDraftResponse).id}
      `;
      expect(replacement?.mode).toBe("replace");
      expect(replacement?.ciphertext).toBeTruthy();
      expect(replacement?.ciphertext).not.toContain("draft-only-replacement");
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("rolls back lazy baseline creation when draft dependencies are invalid and makes provenance immutable in SQL", async () => {
    const unpublishedTool = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/tools",
      headers: { cookie },
      payload: { name: "unpublished-draft-dependency", apiType: "function" },
    });
    expect(unpublishedTool.statusCode).toBe(201);
    const tool = json<any>(unpublishedTool);

    const created = await createAssistant({ name: "Atomic baseline rollback" });
    const assistant = json<any>(created);
    const rejected = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/assistant/${assistant.id}/draft`,
      headers: { authorization: `Bearer ${apiToken}` },
      payload: { model: { toolRefs: [{ toolId: tool.id }] } },
    });
    expect(rejected.statusCode).toBe(409);
    expect(json<any>(rejected).error.code).toBe("TOOL_NOT_PUBLISHED");

    const after = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/assistant/${assistant.id}`, headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(json<any>(after).latestVersion).toBeNull();

    const valid = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/assistant/${assistant.id}/draft`, headers: { authorization: `Bearer ${apiToken}` }, payload: {},
    });
    expect(valid.statusCode).toBe(201);
    const draft = json<any>(valid);

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      await expect(sql`
        UPDATE assistant_drafts SET base_version_label = 'v999' WHERE id = ${draft.id}
      `).rejects.toThrow(/baseVersion is immutable|base version label/i);
      await expect(sql`
        UPDATE assistant_drafts SET created_by = 'forged@example.com' WHERE id = ${draft.id}
      `).rejects.toThrow(/identity and creator metadata are immutable/i);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });
});
