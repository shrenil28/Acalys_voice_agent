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
  const created = await signup(app, "tool-editor@example.com", "Temporary Editor Org");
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
  return login(app, "tool-editor@example.com");
}

async function createTool(app: NestFastifyApplication, cookie: string, name = "isolated_tool") {
  return app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/tools",
    headers: { cookie, "idempotency-key": `create-${name}` },
    payload: { name, apiType: "function" },
  });
}

async function getTool(app: NestFastifyApplication, cookie: string, toolId: string) {
  return app.getHttpAdapter().getInstance().inject({ method: "GET", url: `/dashboard/v1/tools/${toolId}`, headers: { cookie } });
}

describe.sequential("per-user Tool drafts", () => {
  let app: NestFastifyApplication;
  let ownerCookie = "";
  let editorCookie = "";
  let orgId = "";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "tool-draft-owner@example.com", "Draft Isolation Org");
    ownerCookie = owner.cookie;
    orgId = owner.body.organization.id;
    editorCookie = await makeSameOrgEditor(orgId, app);
  });

  afterAll(async () => {
    await app?.close();
  });

  it("isolates in-progress content and ETags by user while keeping the same Tool resource id", async () => {
    const created = await createTool(app, ownerCookie, "isolation");
    expect(created.statusCode).toBe(201);
    const tool = json<any>(created);

    const ownerEdit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      payload: { description: "owner unpublished", fn: { headers: [{ name: "X-Owner", value: "owner-secret" }] } },
    });
    expect(ownerEdit.statusCode).toBe(200);
    expect(ownerEdit.headers.etag).toBe('"2"');
    expect(json<any>(ownerEdit)).toMatchObject({ id: tool.id, draft: true, description: "owner unpublished" });

    const editorView = await getTool(app, editorCookie, tool.id);
    expect(editorView.statusCode).toBe(200);
    expect(editorView.headers.etag).toBe('"1"');
    expect(json<any>(editorView)).toMatchObject({ id: tool.id, draft: false });
    expect(json<any>(editorView).description).not.toBe("owner unpublished");
    expect(json<any>(editorView).fn.headers).toEqual([]);

    const editorEdit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: editorCookie, "if-match": editorView.headers.etag as string },
      payload: { description: "editor unpublished" },
    });
    expect(editorEdit.statusCode).toBe(200);
    expect(editorEdit.headers.etag).toBe('"2"');

    const ownerStillOwn = await getTool(app, ownerCookie, tool.id);
    expect(json<any>(ownerStillOwn)).toMatchObject({ draft: true, description: "owner unpublished" });
    const editorStillOwn = await getTool(app, editorCookie, tool.id);
    expect(json<any>(editorStillOwn)).toMatchObject({ draft: true, description: "editor unpublished" });

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const drafts = await sql<{ user_id: string; revision: number }[]>`
        SELECT user_id, revision FROM tool_drafts WHERE org_id = ${orgId} AND tool_id = ${tool.id}
      `;
      expect(drafts).toHaveLength(2);
      const [parent] = await sql<{ description: string; revision: number }[]>`
        SELECT description, revision FROM tools WHERE id = ${tool.id}
      `;
      expect(parent?.revision).toBe(1);
      expect(parent?.description).not.toBe("owner unpublished");
      const [leak] = await sql<{ n: number }[]>`
        SELECT count(*)::int n FROM tool_http_headers WHERE tool_id = ${tool.id}
      `;
      expect(leak?.n).toBe(0);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("lets concurrent user drafts inherit the same published encrypted-header id without primary-key collisions", async () => {
    const created = await createTool(app, ownerCookie, "shared-header-identity");
    expect(created.statusCode).toBe(201);
    const tool = json<any>(created);
    const withHeader = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      payload: { fn: { headers: [{ name: "X-Shared", value: "shared-header-secret" }] } },
    });
    expect(withHeader.statusCode).toBe(200);
    const published = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/tools/${tool.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": withHeader.headers.etag as string },
      payload: {},
    });
    expect(published.statusCode).toBe(200);

    const ownerBase = await getTool(app, ownerCookie, tool.id);
    const editorBase = await getTool(app, editorCookie, tool.id);
    const ownerDraft = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: ownerCookie, "if-match": ownerBase.headers.etag as string },
      payload: { description: "owner branches with inherited header" },
    });
    const editorDraft = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: editorCookie, "if-match": editorBase.headers.etag as string },
      payload: { description: "editor branches with inherited header" },
    });
    expect(ownerDraft.statusCode).toBe(200);
    expect(editorDraft.statusCode).toBe(200);

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const rows = await sql<{ draft_id: string; id: string; ciphertext: string }[]>`
        SELECT draft_id, id, value_ciphertext ciphertext
        FROM tool_draft_http_headers
        WHERE org_id = ${orgId} AND tool_id = ${tool.id}
        ORDER BY draft_id
      `;
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((row) => row.draft_id)).size).toBe(2);
      expect(new Set(rows.map((row) => row.id)).size).toBe(1);
      expect(rows.every((row) => row.ciphertext && !row.ciphertext.includes("shared-header-secret"))).toBe(true);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("publishing consumes only the caller draft; another user's draft survives and can become the next version", async () => {
    const created = await createTool(app, ownerCookie, "publish-race");
    const tool = json<any>(created);
    const ownerEdit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      payload: { description: "owner v1 candidate" },
    });
    const editorBase = await getTool(app, editorCookie, tool.id);
    const editorEdit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: editorCookie, "if-match": editorBase.headers.etag as string },
      payload: { description: "editor independent candidate" },
    });
    expect(ownerEdit.statusCode).toBe(200);
    expect(editorEdit.statusCode).toBe(200);

    const ownerPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": ownerEdit.headers.etag as string },
      payload: { name: "Owner publish" },
    });
    expect(ownerPublish.statusCode).toBe(200);
    expect(json<any>(ownerPublish)).toMatchObject({ version: "v1", draft: false, description: "owner v1 candidate" });

    const editorAfterOwnerPublish = await getTool(app, editorCookie, tool.id);
    expect(editorAfterOwnerPublish.headers.etag).toBe(editorEdit.headers.etag);
    expect(json<any>(editorAfterOwnerPublish)).toMatchObject({ version: "v1", draft: true, description: "editor independent candidate" });

    const editorPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
      headers: { cookie: editorCookie, "if-match": editorAfterOwnerPublish.headers.etag as string },
      payload: { name: "Editor publish" },
    });
    expect(editorPublish.statusCode).toBe(200);
    expect(json<any>(editorPublish)).toMatchObject({ version: "v2", draft: false, description: "editor independent candidate" });

    const ownerSeesCurrent = await getTool(app, ownerCookie, tool.id);
    expect(json<any>(ownerSeesCurrent)).toMatchObject({ version: "v2", draft: false, description: "editor independent candidate" });
    const history = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    expect(history.map((v) => [v.versionNumber, v.name, v.current])).toEqual([
      [2, "Editor publish", true],
      [1, "Owner publish", false],
    ]);
  });

  it("restore affects only the caller draft and never moves the published pointer", async () => {
    const created = await createTool(app, ownerCookie, "restore-isolation");
    const tool = json<any>(created);
    const edit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string }, payload: { description: "published v1" },
    });
    const published = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": edit.headers.etag as string }, payload: {},
    });
    const versions = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    const v1 = versions[0];

    const ownerV2Draft = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: ownerCookie, "if-match": published.headers.etag as string }, payload: { description: "owner newer draft" },
    });
    const editorBefore = await getTool(app, editorCookie, tool.id);
    const restored = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/versions/${v1.id}/restore`,
      headers: { cookie: editorCookie, "if-match": editorBefore.headers.etag as string },
    });
    expect(restored.statusCode).toBe(200);
    expect(json<any>(restored)).toMatchObject({ version: "v1", draft: false, description: "published v1" });
    // Restoring the exact current version is a semantic no-op: it does not manufacture a draft.
    expect(restored.headers.etag).toBe(editorBefore.headers.etag);

    const ownerAfter = await getTool(app, ownerCookie, tool.id);
    expect(ownerAfter.headers.etag).toBe(ownerV2Draft.headers.etag);
    expect(json<any>(ownerAfter)).toMatchObject({ draft: true, description: "owner newer draft" });
  });

  it("blocks credential deletion while any user's unpublished draft references it", async () => {
    const credentialResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie: ownerCookie }, payload: {
        name: "Draft OAuth", tokenUrl: "https://identity.example.com/token", clientId: "draft-client", clientSecret: "draft-secret", scope: "read",
      },
    });
    expect(credentialResponse.statusCode).toBe(201);
    const credential = json<any>(credentialResponse);
    const created = await createTool(app, editorCookie, "credential-draft");
    const tool = json<any>(created);
    const attached = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: editorCookie, "if-match": created.headers.etag as string }, payload: { fn: { credential: credential.id } },
    });
    expect(attached.statusCode).toBe(200);

    const blocked = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/credentials/${credential.id}`, headers: { cookie: ownerCookie },
    });
    expect(blocked.statusCode).toBe(409);
    expect(json<any>(blocked).error).toMatchObject({ code: "CREDENTIAL_IN_USE" });
    expect(json<any>(blocked).error.details).toMatchObject({ toolId: tool.id, usage: "tool_draft" });

    const detached = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: editorCookie, "if-match": attached.headers.etag as string }, payload: { fn: { credential: "none" } },
    });
    expect(detached.statusCode).toBe(200);
    const deleted = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/credentials/${credential.id}`, headers: { cookie: ownerCookie },
    });
    expect(deleted.statusCode).toBe(204);
  });
  it("serializes concurrent publishers into distinct consecutive versions, never a duplicate number", async () => {
    const created = await createTool(app, ownerCookie, "concurrent_publish");
    expect(created.statusCode).toBe(201);
    const tool = json<any>(created);

    const configured = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      payload: { fn: { serverUrl: "https://hooks.example.com/race" } },
    });
    const base = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": configured.headers.etag as string }, payload: {},
    });
    expect(json<any>(base).version).toBe("v1");

    // Two members of the same organization, each holding their own private draft of one Tool.
    const ownerEdit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: ownerCookie, "if-match": base.headers.etag as string },
      payload: { description: "owner change" },
    });
    const editorTool = await getTool(app, editorCookie, tool.id);
    const editorEdit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie: editorCookie, "if-match": editorTool.headers.etag as string },
      payload: { description: "teammate change" },
    });
    expect(ownerEdit.statusCode).toBe(200);
    expect(editorEdit.statusCode).toBe(200);

    // Published simultaneously. Publication takes an advisory lock keyed on the Tool before it
    // reads the highest version number, so the two are serialized rather than both reading the
    // same maximum and minting the same one.
    const outcomes = await Promise.all([
      app.getHttpAdapter().getInstance().inject({
        method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
        headers: { cookie: ownerCookie, "if-match": ownerEdit.headers.etag as string }, payload: {},
      }),
      app.getHttpAdapter().getInstance().inject({
        method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
        headers: { cookie: editorCookie, "if-match": editorEdit.headers.etag as string }, payload: {},
      }),
    ]);

    for (const outcome of outcomes) {
      // Either it published, or it lost the race deterministically. A 5xx, or a success that
      // silently reused a number, would both be failures here.
      expect([200, 412]).toContain(outcome.statusCode);
    }

    const history = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    const labels = history.map((version: any) => version.label);
    expect(new Set(labels).size).toBe(labels.length);

    // Numbering stays gapless and consecutive: no lost publication, no duplicate number.
    const numbers = history.map((version: any) => version.versionNumber).sort((a: number, b: number) => a - b);
    expect(numbers).toEqual(Array.from({ length: numbers.length }, (_, index) => index + 1));

    // Exactly one version is current, and it is the highest number.
    const current = history.filter((version: any) => version.current);
    expect(current).toHaveLength(1);
    expect(current[0].versionNumber).toBe(Math.max(...numbers));

    const successes = outcomes.filter((outcome) => outcome.statusCode === 200).length;
    expect(labels.length).toBe(1 + successes);
  });
});
