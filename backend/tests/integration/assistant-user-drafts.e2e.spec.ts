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
  const created = await signup(app, "assistant-editor@example.com", "Temporary Assistant Editor Org");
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
  return login(app, "assistant-editor@example.com");
}

async function createAssistant(app: NestFastifyApplication, cookie: string, payload: Record<string, unknown> = {}) {
  return app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/assistants",
    headers: { cookie },
    payload,
  });
}

async function getAssistant(app: NestFastifyApplication, cookie: string, assistantId: string) {
  return app.getHttpAdapter().getInstance().inject({
    method: "GET",
    url: `/dashboard/v1/assistants/${assistantId}`,
    headers: { cookie },
  });
}

describe.sequential("per-user Assistant drafts", () => {
  let app: NestFastifyApplication;
  let ownerCookie = "";
  let editorCookie = "";
  let orgId = "";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const owner = await signup(app, "assistant-draft-owner@example.com", "Assistant Draft Isolation Org");
    ownerCookie = owner.cookie;
    orgId = owner.body.organization.id;
    editorCookie = await makeSameOrgEditor(orgId, app);
  });

  afterAll(async () => {
    await app?.close();
  });

  it("isolates configuration, search results, and ETags by user while keeping one shared Assistant id", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Shared assistant", model: { systemPrompt: "shared" } });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);

    const ownerEdit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      payload: { name: "Owner private draft", model: { systemPrompt: "owner unpublished" } },
    });
    expect(ownerEdit.statusCode).toBe(200);
    expect(ownerEdit.headers.etag).toBe('"2"');
    expect(json<any>(ownerEdit)).toMatchObject({ id: assistant.id, name: "Owner private draft", model: { systemPrompt: "owner unpublished" } });

    const editorView = await getAssistant(app, editorCookie, assistant.id);
    expect(editorView.statusCode).toBe(200);
    expect(editorView.headers.etag).toBe('"1"');
    expect(json<any>(editorView)).toMatchObject({ id: assistant.id, name: "Shared assistant", model: { systemPrompt: "shared" } });

    const ownerSearch = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/assistants?search=Owner%20private%20draft", headers: { cookie: ownerCookie },
    });
    expect(ownerSearch.statusCode).toBe(200);
    expect(json<any[]>(ownerSearch).map((item) => item.id)).toContain(assistant.id);
    const editorSearch = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/assistants?search=Owner%20private%20draft", headers: { cookie: editorCookie },
    });
    expect(editorSearch.statusCode).toBe(200);
    expect(json<any[]>(editorSearch).map((item) => item.id)).not.toContain(assistant.id);

    const editorEdit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: editorCookie, "if-match": editorView.headers.etag as string },
      payload: { name: "Editor private draft" },
    });
    expect(editorEdit.statusCode).toBe(200);
    expect(editorEdit.headers.etag).toBe('"2"');

    const ownerStillOwn = await getAssistant(app, ownerCookie, assistant.id);
    const editorStillOwn = await getAssistant(app, editorCookie, assistant.id);
    expect(json<any>(ownerStillOwn).name).toBe("Owner private draft");
    expect(json<any>(editorStillOwn).name).toBe("Editor private draft");

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const drafts = await sql<{ user_id: string; revision: number; name: string }[]>`
        SELECT user_id, revision, name FROM assistant_drafts WHERE org_id = ${orgId} AND assistant_id = ${assistant.id}
      `;
      expect(drafts).toHaveLength(2);
      const inheritedChildren = await sql<{ id: string; copies: number }[]>`
        SELECT id, count(*)::int copies
        FROM assistant_draft_inline_tools
        WHERE org_id = ${orgId} AND assistant_id = ${assistant.id}
        GROUP BY id
        HAVING count(*) > 1
      `;
      // Both drafts inherit the same published inline-tool identity. Child ids are scoped by
      // draft_id, so that valid branching cannot collide at the database primary key.
      expect(inheritedChildren.some((row) => row.copies === 2)).toBe(true);
      const [parent] = await sql<{ name: string; revision: number; model: any }[]>`
        SELECT name, revision, model FROM assistants WHERE id = ${assistant.id}
      `;
      expect(parent).toMatchObject({ name: "Shared assistant", revision: 1 });
      expect(parent?.model.systemPrompt).toBe("shared");
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("invalidates an owner's publish review when another editor publishes a new current version without changing the owner's draft revision", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Publish review race" });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);

    const initialPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
    });
    expect(initialPublish.statusCode).toBe(200);
    expect(json<any>(initialPublish).version.label).toBe("v1");

    const ownerEdit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": initialPublish.headers.etag as string },
      payload: { name: "Owner reviewed draft" },
    });
    expect(ownerEdit.statusCode).toBe(200);

    const ownerReview = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/assistants/${assistant.id}/draft/diff`,
      headers: { cookie: ownerCookie },
    });
    expect(ownerReview.statusCode).toBe(200);
    expect(ownerReview.headers.etag).toBe(ownerEdit.headers.etag);
    const review = json<any>(ownerReview);
    expect(review.baseVersion.label).toBe("v1");

    const editorBase = await getAssistant(app, editorCookie, assistant.id);
    expect(editorBase.statusCode).toBe(200);
    const editorEdit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: editorCookie, "if-match": editorBase.headers.etag as string },
      payload: { name: "Editor publishes first" },
    });
    expect(editorEdit.statusCode).toBe(200);
    const editorPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: editorCookie, "if-match": editorEdit.headers.etag as string },
    });
    expect(editorPublish.statusCode).toBe(200);
    expect(json<any>(editorPublish).version.label).toBe("v2");

    // The owner's private draft revision is intentionally unchanged by the teammate's publish.
    const ownerStillDrafting = await getAssistant(app, ownerCookie, assistant.id);
    expect(ownerStillDrafting.statusCode).toBe(200);
    expect(ownerStillDrafting.headers.etag).toBe(ownerReview.headers.etag);
    expect(json<any>(ownerStillDrafting).name).toBe("Owner reviewed draft");

    const rejected = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": ownerStillDrafting.headers.etag as string },
      payload: { name: "Owner stale review", reviewToken: review.reviewToken },
    });
    expect(rejected.statusCode).toBe(412);
    expect(json<any>(rejected).error.code).toBe("ASSISTANT_PUBLISH_REVIEW_STALE");

    const refreshedReview = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/assistants/${assistant.id}/draft/diff`,
      headers: { cookie: ownerCookie },
    });
    expect(refreshedReview.statusCode).toBe(200);
    expect(json<any>(refreshedReview).baseVersion.label).toBe("v2");
  });

  it("discards only the caller draft, rejects stale ETags, cascades draft secret material, and is retry-safe", async () => {
    const created = await createAssistant(app, ownerCookie, {
      name: "Discard base",
      runtimeServer: { url: "https://example.com/base" }, advanced: { serverUrlSecret: "published-secret" },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);

    const ownerEdit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      payload: { name: "Owner discard me", advanced: { serverUrlSecret: "owner-draft-secret" } },
    });
    expect(ownerEdit.statusCode).toBe(200);

    const editorBase = await getAssistant(app, editorCookie, assistant.id);
    const editorEdit = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: editorCookie, "if-match": editorBase.headers.etag as string },
      payload: { name: "Editor keep me" },
    });
    expect(editorEdit.statusCode).toBe(200);

    const staleDiscard = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE",
      url: `/dashboard/v1/assistants/${assistant.id}/draft`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
    });
    expect(staleDiscard.statusCode).toBe(412);

    const discard = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE",
      url: `/dashboard/v1/assistants/${assistant.id}/draft`,
      headers: { cookie: ownerCookie, "if-match": ownerEdit.headers.etag as string },
    });
    expect(discard.statusCode).toBe(200);
    expect(json<any>(discard)).toMatchObject({ name: "Discard base", advanced: { serverUrlSecret: "" } });

    const editorStillDrafting = await getAssistant(app, editorCookie, assistant.id);
    expect(editorStillDrafting.statusCode).toBe(200);
    expect(json<any>(editorStillDrafting).name).toBe("Editor keep me");
    expect(editorStillDrafting.headers.etag).toBe(editorEdit.headers.etag);

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const drafts = await sql<{ name: string; draft_id: string }[]>`
        SELECT d.name, d.id draft_id
        FROM assistant_drafts d
        WHERE d.org_id = ${orgId} AND d.assistant_id = ${assistant.id}
      `;
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.name).toBe("Editor keep me");
      const [draftSecrets] = await sql<{ n: number }[]>`
        SELECT count(*)::int n
        FROM assistant_draft_secrets s
        JOIN assistant_drafts d ON d.id = s.draft_id
        WHERE d.org_id = ${orgId} AND d.assistant_id = ${assistant.id}
      `;
      expect(draftSecrets?.n).toBe(0);
    } finally {
      await sql.end({ timeout: 2 });
    }

    const repeat = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE",
      url: `/dashboard/v1/assistants/${assistant.id}/draft`,
      headers: { cookie: ownerCookie, "if-match": discard.headers.etag as string },
    });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.headers.etag).toBe(discard.headers.etag);
    expect(json<any>(repeat).name).toBe("Discard base");
  });

  it("publishes only the caller draft, applies encrypted secret intent, and lets another stale-base draft become the next version", async () => {
    const created = await createAssistant(app, ownerCookie, {
      name: "Secret base",
      runtimeServer: { url: "https://example.com/hook" }, advanced: { serverUrlSecret: "shared-secret" },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const [sharedBefore] = await sql<{ ciphertext: string }[]>`
        SELECT server_url_secret_ciphertext ciphertext FROM assistant_secrets WHERE assistant_id = ${assistant.id}
      `;

      const ownerEdit = await app.getHttpAdapter().getInstance().inject({
        method: "PATCH",
        url: `/dashboard/v1/assistants/${assistant.id}`,
        headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
        payload: { name: "Owner candidate", advanced: { serverUrlSecret: "owner-replacement" } },
      });
      expect(ownerEdit.statusCode).toBe(200);

      const [sharedWhileDrafting] = await sql<{ ciphertext: string }[]>`
        SELECT server_url_secret_ciphertext ciphertext FROM assistant_secrets WHERE assistant_id = ${assistant.id}
      `;
      const [draftSecret] = await sql<{ ciphertext: string; mode: string }[]>`
        SELECT s.server_url_secret_ciphertext ciphertext, d.server_url_secret_mode mode
        FROM assistant_draft_secrets s JOIN assistant_drafts d ON d.id = s.draft_id
        WHERE d.assistant_id = ${assistant.id} AND d.org_id = ${orgId}
      `;
      expect(sharedWhileDrafting?.ciphertext).toBe(sharedBefore?.ciphertext);
      expect(draftSecret?.mode).toBe("replace");
      expect(draftSecret?.ciphertext).toBeTruthy();
      expect(draftSecret?.ciphertext).not.toContain("owner-replacement");

      const editorBase = await getAssistant(app, editorCookie, assistant.id);
      const editorEdit = await app.getHttpAdapter().getInstance().inject({
        method: "PATCH",
        url: `/dashboard/v1/assistants/${assistant.id}`,
        headers: { cookie: editorCookie, "if-match": editorBase.headers.etag as string },
        payload: { name: "Editor independent candidate" },
      });
      expect(editorEdit.statusCode).toBe(200);

      const ownerPublish = await app.getHttpAdapter().getInstance().inject({
        method: "POST",
        url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: ownerCookie, "if-match": ownerEdit.headers.etag as string },
      });
      expect(ownerPublish.statusCode).toBe(200);
      const ownerPublished = json<any>(ownerPublish);
      expect(ownerPublished.createdVersion).toBe(true);
      expect(ownerPublished.version).toMatchObject({ label: "v1", current: true });
      expect(ownerPublished.assistant).toMatchObject({ name: "Owner candidate", version: "v1" });

      const [sharedAfterOwner] = await sql<{ ciphertext: string }[]>`
        SELECT server_url_secret_ciphertext ciphertext FROM assistant_secrets WHERE assistant_id = ${assistant.id}
      `;
      expect(sharedAfterOwner?.ciphertext).toBeTruthy();
      expect(sharedAfterOwner?.ciphertext).not.toBe(sharedBefore?.ciphertext);

      const editorAfterOwner = await getAssistant(app, editorCookie, assistant.id);
      expect(editorAfterOwner.headers.etag).toBe(editorEdit.headers.etag);
      expect(json<any>(editorAfterOwner)).toMatchObject({ name: "Editor independent candidate", version: "v1" });

      const [remainingDrafts] = await sql<{ n: number }[]>`
        SELECT count(*)::int n FROM assistant_drafts WHERE assistant_id = ${assistant.id}
      `;
      expect(remainingDrafts?.n).toBe(1);

      const editorPublish = await app.getHttpAdapter().getInstance().inject({
        method: "POST",
        url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: editorCookie, "if-match": editorAfterOwner.headers.etag as string },
      });
      expect(editorPublish.statusCode).toBe(200);
      const editorPublished = json<any>(editorPublish);
      expect(editorPublished.version).toMatchObject({ label: "v2", current: true });
      expect(editorPublished.assistant).toMatchObject({ name: "Editor independent candidate", version: "v2" });

      const [sharedAfterEditor] = await sql<{ ciphertext: string }[]>`
        SELECT server_url_secret_ciphertext ciphertext FROM assistant_secrets WHERE assistant_id = ${assistant.id}
      `;
      // Editor inherited the already-materialized secret; publishing their stale-base draft must
      // not roll the owner's secret replacement backward or re-encrypt it gratuitously.
      expect(sharedAfterEditor?.ciphertext).toBe(sharedAfterOwner?.ciphertext);

      const history = json<any[]>(await app.getHttpAdapter().getInstance().inject({
        method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/versions`, headers: { cookie: ownerCookie },
      }));
      expect(history.map((v) => [v.versionNumber, v.current])).toEqual([[2, true], [1, false]]);
      const [draftCount] = await sql<{ n: number }[]>`
        SELECT count(*)::int n FROM assistant_drafts WHERE assistant_id = ${assistant.id}
      `;
      expect(draftCount?.n).toBe(0);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("keeps secret clear pending in the caller draft until Publish", async () => {
    const created = await createAssistant(app, ownerCookie, {
      name: "Clear secret",
      runtimeServer: { url: "https://example.com/hook" }, advanced: { serverUrlSecret: "delete-on-publish" },
    });
    const assistant = json<any>(created);
    const cleared = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE",
      url: `/dashboard/v1/assistants/${assistant.id}/advanced/server-url-secret`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
    });
    expect(cleared.statusCode).toBe(200);

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const [pending] = await sql<{ mode: string; shared_count: number; draft_secret_count: number }[]>`
        SELECT d.server_url_secret_mode mode,
          (SELECT count(*)::int FROM assistant_secrets s WHERE s.assistant_id = d.assistant_id) shared_count,
          (SELECT count(*)::int FROM assistant_draft_secrets ds WHERE ds.draft_id = d.id) draft_secret_count
        FROM assistant_drafts d WHERE d.assistant_id = ${assistant.id}
      `;
      expect(pending).toMatchObject({ mode: "clear", shared_count: 1, draft_secret_count: 0 });

      const published = await app.getHttpAdapter().getInstance().inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: ownerCookie, "if-match": cleared.headers.etag as string },
      });
      expect(published.statusCode).toBe(200);
      const [after] = await sql<{ n: number }[]>`
        SELECT count(*)::int n FROM assistant_secrets WHERE assistant_id = ${assistant.id}
      `;
      expect(after?.n).toBe(0);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("historical restore consumes only the caller draft and leaves another editor's draft intact", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Published v1" });
    const assistant = json<any>(created);
    const firstPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
    });
    expect(firstPublish.statusCode).toBe(200);
    const v1 = json<any>(firstPublish).version;

    const ownerV2Draft = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": firstPublish.headers.etag as string }, payload: { name: "Owner v2" },
    });
    const editorBase = await getAssistant(app, editorCookie, assistant.id);
    const editorDraft = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: editorCookie, "if-match": editorBase.headers.etag as string }, payload: { name: "Editor unpublished" },
    });
    expect(editorDraft.statusCode).toBe(200);

    const ownerPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": ownerV2Draft.headers.etag as string },
    });
    expect(ownerPublish.statusCode).toBe(200);
    expect(json<any>(ownerPublish).version.label).toBe("v2");

    // Owner starts another private draft after v2. Editor's older draft still has its own ETag.
    const ownerCurrent = await getAssistant(app, ownerCookie, assistant.id);
    const ownerSurvivingDraft = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": ownerCurrent.headers.etag as string }, payload: { name: "Owner future draft" },
    });
    expect(ownerSurvivingDraft.statusCode).toBe(200);

    const editorBeforeRestore = await getAssistant(app, editorCookie, assistant.id);
    expect(editorBeforeRestore.headers.etag).toBe(editorDraft.headers.etag);
    expect(json<any>(editorBeforeRestore).name).toBe("Editor unpublished");

    const restored = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/versions/${v1.id}/restore`,
      headers: { cookie: editorCookie, "if-match": editorBeforeRestore.headers.etag as string },
    });
    expect(restored.statusCode).toBe(200);
    expect(json<any>(restored)).toMatchObject({ name: "Published v1", version: "v3" });

    const ownerAfterRestore = await getAssistant(app, ownerCookie, assistant.id);
    expect(ownerAfterRestore.headers.etag).toBe(ownerSurvivingDraft.headers.etag);
    expect(json<any>(ownerAfterRestore)).toMatchObject({ name: "Owner future draft", version: "v3" });

    const history = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/versions`, headers: { cookie: editorCookie },
    }));
    expect(history.map((v) => [v.versionNumber, v.current])).toEqual([[3, true], [2, false], [1, false]]);

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      const [remaining] = await sql<{ n: number }[]>`
        SELECT count(*)::int n FROM assistant_drafts WHERE assistant_id = ${assistant.id}
      `;
      expect(remaining?.n).toBe(1);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });
});
