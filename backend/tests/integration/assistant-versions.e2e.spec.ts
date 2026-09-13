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

async function createAssistant(app: NestFastifyApplication, cookie: string, payload: Record<string, unknown> = {}) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload,
  });
  expect(response.statusCode).toBe(201);
  return response;
}

async function captureVersion(app: NestFastifyApplication, cookie: string, assistantId: string, payload: Record<string, unknown> = {}) {
  return app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: `/dashboard/v1/assistants/${assistantId}/versions`,
    headers: { cookie },
    payload,
  });
}

describe.sequential("assistant immutable versions", () => {
  let app: NestFastifyApplication;
  let ownerCookie: string;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    ownerCookie = (await signup(app, "version-owner@example.com", "Version Org")).cookie;
  });

  afterAll(async () => {
    await app?.close();
  });

  it("captures concurrent versions with contiguous server-owned labels without changing the draft revision", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Concurrent versions" });
    const assistant = json<any>(created);
    const originalEtag = created.headers.etag;

    const responses = await Promise.all(Array.from({ length: 6 }, (_, index) =>
      captureVersion(app, ownerCookie, assistant.id, { name: `Snapshot ${index + 1}` })));
    expect(responses.every((response) => response.statusCode === 201)).toBe(true);
    const versions = responses.map((response) => json<any>(response));
    expect(new Set(versions.map((version) => version.versionNumber)).size).toBe(6);
    expect(versions.map((version) => version.versionNumber).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);

    const fetched = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie: ownerCookie },
    });
    expect(fetched.headers.etag).toBe(originalEtag);
  });

  it("keeps historical content stable after the assistant draft changes", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Before", model: { systemPrompt: "old prompt" } });
    const assistant = json<any>(created);
    const captured = await captureVersion(app, ownerCookie, assistant.id, { name: "Before edit" });
    expect(captured.statusCode).toBe(201);
    const version = json<any>(captured);

    const changed = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      payload: { name: "After", model: { systemPrompt: "new prompt" } },
    });
    expect(changed.statusCode).toBe(200);

    const history = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/assistants/${assistant.id}/versions/${version.id}`,
      headers: { cookie: ownerCookie },
    });
    expect(history.statusCode).toBe(200);
    expect(json<any>(history).snapshot).toMatchObject({ name: "Before", model: { systemPrompt: "old prompt" } });
  });

  it("atomically publishes the current draft, reuses the current pointer across duplicate snapshots, and creates a new version only after semantic edits", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Atomic publish" });
    const assistant = json<any>(created);

    const firstPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
    });
    expect(firstPublish.statusCode).toBe(200);
    const first = json<any>(firstPublish);
    expect(first.createdVersion).toBe(true);
    expect(first.version.current).toBe(true);
    expect(first.version.label).toBe("v1");

    // A manual checkpoint with identical content is valid history, but must not steal current.
    const duplicateSnapshot = await captureVersion(app, ownerCookie, assistant.id, { name: "Same bytes, different note" });
    expect(duplicateSnapshot.statusCode).toBe(201);
    expect(json<any>(duplicateSnapshot).id).not.toBe(first.version.id);

    const unchangedPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": firstPublish.headers.etag as string },
    });
    expect(unchangedPublish.statusCode).toBe(200);
    const unchanged = json<any>(unchangedPublish);
    expect(unchanged.createdVersion).toBe(false);
    expect(unchanged.version.id).toBe(first.version.id);
    expect(unchangedPublish.headers.etag).toBe(firstPublish.headers.etag);

    const edited = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": firstPublish.headers.etag as string },
      payload: { name: "Semantic change" },
    });
    expect(edited.statusCode).toBe(200);

    const changedPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": edited.headers.etag as string },
    });
    expect(changedPublish.statusCode).toBe(200);
    const changed = json<any>(changedPublish);
    expect(changed.createdVersion).toBe(true);
    expect(changed.version.id).not.toBe(first.version.id);
    expect(changed.version.current).toBe(true);
  });

  it("writes normal Publish name/description atomically while Quick Publish keeps stable server defaults", async () => {
    const namedCreated = await createAssistant(app, ownerCookie, { name: "Named publish" });
    const namedAssistant = json<any>(namedCreated);
    const edited = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${namedAssistant.id}`,
      headers: { cookie: ownerCookie, "if-match": namedCreated.headers.etag as string },
      payload: { name: "Named publish draft" },
    });
    expect(edited.statusCode).toBe(200);

    const namedPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${namedAssistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": edited.headers.etag as string },
      payload: { name: "Improve opening", description: "Reviewed prompt and Tool selections." },
    });
    expect(namedPublish.statusCode).toBe(200);
    expect(json<any>(namedPublish).version).toMatchObject({
      label: "v1",
      name: "Improve opening",
      description: "Reviewed prompt and Tool selections.",
      current: true,
    });

    const quickCreated = await createAssistant(app, ownerCookie, { name: "Quick publish" });
    const quickAssistant = json<any>(quickCreated);
    const quickPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${quickAssistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": quickCreated.headers.etag as string },
    });
    expect(quickPublish.statusCode).toBe(200);
    expect(json<any>(quickPublish).version).toMatchObject({ name: "Untitled version", description: "" });

    const invalid = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${quickAssistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": quickPublish.headers.etag as string },
      payload: { name: "" },
    });
    expect(invalid.statusCode).toBe(422);
  });

  it("reviews the exact draft/current baseline before normal Publish and rejects a stale review token after a later edit", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Review initial", model: { systemPrompt: "initial prompt" } });
    const assistant = json<any>(created);

    const initialReview = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/assistants/${assistant.id}/draft/diff`,
      headers: { cookie: ownerCookie },
    });
    expect(initialReview.statusCode).toBe(200);
    expect(initialReview.headers.etag).toBe(created.headers.etag);
    const initialDiff = json<any>(initialReview);
    expect(initialDiff).toMatchObject({ baseVersion: null, effectiveRevision: 1, hasDraft: false });
    expect(typeof initialDiff.reviewToken).toBe("string");
    expect(initialDiff.changes.some((change: any) => change.path === "/name" && change.kind === "added")).toBe(true);

    const reviewedInitialPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": initialReview.headers.etag as string },
      payload: { name: "Initial reviewed publish", reviewToken: initialDiff.reviewToken },
    });
    expect(reviewedInitialPublish.statusCode).toBe(200);
    expect(json<any>(reviewedInitialPublish).version).toMatchObject({ label: "v1", name: "Initial reviewed publish", current: true });

    const edited = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": reviewedInitialPublish.headers.etag as string },
      payload: { name: "Reviewed draft", model: { systemPrompt: "reviewed prompt" } },
    });
    expect(edited.statusCode).toBe(200);

    const review = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/assistants/${assistant.id}/draft/diff`,
      headers: { cookie: ownerCookie },
    });
    expect(review.statusCode).toBe(200);
    expect(review.headers.etag).toBe(edited.headers.etag);
    const reviewed = json<any>(review);
    expect(reviewed.baseVersion).toMatchObject({ label: "v1", current: true });
    expect(reviewed.hasDraft).toBe(true);
    expect(reviewed.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "/name", kind: "changed", before: "Review initial", after: "Reviewed draft" }),
      expect.objectContaining({ path: "/model/systemPrompt", kind: "changed", before: "initial prompt", after: "reviewed prompt" }),
    ]));

    // Mutate after the review, then deliberately send the *new* ETag with the old review token.
    // This proves the review token is an independent TOCTOU precondition rather than merely a
    // duplicate revision check.
    const editedAgain = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": review.headers.etag as string },
      payload: { name: "Changed after review" },
    });
    expect(editedAgain.statusCode).toBe(200);

    const staleReviewPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": editedAgain.headers.etag as string },
      payload: { name: "Must not publish", reviewToken: reviewed.reviewToken },
    });
    expect(staleReviewPublish.statusCode).toBe(412);
    expect(json<any>(staleReviewPublish).error.code).toBe("ASSISTANT_PUBLISH_REVIEW_STALE");

    const refreshedReview = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/assistants/${assistant.id}/draft/diff`,
      headers: { cookie: ownerCookie },
    });
    const refreshed = json<any>(refreshedReview);
    const publish = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": refreshedReview.headers.etag as string },
      payload: { name: "Reviewed v2", description: "Published only after refreshing the review.", reviewToken: refreshed.reviewToken },
    });
    expect(publish.statusCode).toBe(200);
    expect(json<any>(publish).version).toMatchObject({ label: "v2", name: "Reviewed v2", current: true });
  });

  it("rejects an old review when an identical draft is discarded and recreated at the same numeric revision", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Draft identity review" });
    const assistant = json<any>(created);
    const initialPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
    });
    expect(initialPublish.statusCode).toBe(200);

    const firstDraft = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": initialPublish.headers.etag as string },
      payload: { name: "Identical recreated bytes" },
    });
    expect(firstDraft.statusCode).toBe(200);
    const firstReview = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/draft/diff`, headers: { cookie: ownerCookie },
    });
    expect(firstReview.statusCode).toBe(200);
    const staleToken = json<any>(firstReview).reviewToken;

    const discarded = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/assistants/${assistant.id}/draft`,
      headers: { cookie: ownerCookie, "if-match": firstDraft.headers.etag as string },
    });
    expect(discarded.statusCode).toBe(200);

    const recreated = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": discarded.headers.etag as string },
      payload: { name: "Identical recreated bytes" },
    });
    expect(recreated.statusCode).toBe(200);
    // Both drafts are one edit beyond the same shared revision, so the numeric ETag is equal.
    expect(recreated.headers.etag).toBe(firstDraft.headers.etag);

    const rejected = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": recreated.headers.etag as string },
      payload: { name: "Must re-review", reviewToken: staleToken },
    });
    expect(rejected.statusCode).toBe(412);
    expect(json<any>(rejected).error.code).toBe("ASSISTANT_PUBLISH_REVIEW_STALE");
  });

  it("shows pending server-secret publication effects only as redacted add/replace/remove changes", async () => {
    const createdWithoutSecret = await createAssistant(app, ownerCookie, { name: "Secret review add" });
    const assistantWithoutSecret = json<any>(createdWithoutSecret);
    const publishedWithoutSecret = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantWithoutSecret.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": createdWithoutSecret.headers.etag as string },
    });
    expect(publishedWithoutSecret.statusCode).toBe(200);

    const addedSecret = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${assistantWithoutSecret.id}/advanced`,
      headers: { cookie: ownerCookie, "if-match": publishedWithoutSecret.headers.etag as string },
      payload: { serverUrlSecret: "draft-secret-must-never-leak" },
    });
    expect(addedSecret.statusCode).toBe(200);
    const addReview = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistantWithoutSecret.id}/draft/diff`, headers: { cookie: ownerCookie },
    });
    expect(addReview.statusCode).toBe(200);
    expect(addReview.body).not.toContain("draft-secret-must-never-leak");
    expect(json<any>(addReview).changes).toContainEqual({
      path: "/advanced/serverUrlSecret", kind: "added", after: "[replacement secret]",
    });

    const publishAddedSecret = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantWithoutSecret.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": addReview.headers.etag as string },
      payload: { reviewToken: json<any>(addReview).reviewToken },
    });
    expect(publishAddedSecret.statusCode).toBe(200);

    const replace = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistantWithoutSecret.id}/advanced`,
      headers: { cookie: ownerCookie, "if-match": publishAddedSecret.headers.etag as string },
      payload: { serverUrlSecret: "second-secret-must-never-leak" },
    });
    expect(replace.statusCode).toBe(200);
    const replaceReview = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistantWithoutSecret.id}/draft/diff`, headers: { cookie: ownerCookie },
    });
    expect(replaceReview.body).not.toContain("second-secret-must-never-leak");
    expect(json<any>(replaceReview).changes).toContainEqual({
      path: "/advanced/serverUrlSecret", kind: "changed", before: "[redacted]", after: "[replacement secret]",
    });

    const clear = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/assistants/${assistantWithoutSecret.id}/advanced/server-url-secret`,
      headers: { cookie: ownerCookie, "if-match": replace.headers.etag as string },
    });
    expect(clear.statusCode).toBe(200);
    const clearReview = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistantWithoutSecret.id}/draft/diff`, headers: { cookie: ownerCookie },
    });
    expect(json<any>(clearReview).changes).toContainEqual({
      path: "/advanced/serverUrlSecret", kind: "removed", before: "[redacted]",
    });
    expect(clearReview.body).not.toContain("second-secret-must-never-leak");
  });

  it("materializes a captured version as shared live state without consuming the caller draft, rejects stale writers, and is retry-idempotent", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Captured state" });
    const assistant = json<any>(created);
    const capture = await captureVersion(app, ownerCookie, assistant.id);
    const version = json<any>(capture);

    const edited = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      payload: { name: "Unpublished draft edit" },
    });
    expect(edited.statusCode).toBe(200);

    const stalePublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/versions/${version.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
    });
    expect(stalePublish.statusCode).toBe(412);

    const publish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/versions/${version.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": edited.headers.etag as string },
    });
    expect(publish.statusCode).toBe(200);
    const published = json<any>(publish);
    expect(published.version.current).toBe(true);
    expect(published.version.publishedAt).toBeTruthy();
    // Dashboard reads still overlay this caller's private draft.
    expect(published.assistant.name).toBe("Unpublished draft edit");
    expect(published.assistant.version).toBe(version.label);

    const dbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(dbUrl, { max: 1, prepare: false });
    try {
      const [parent] = await sql<{ name: string; published_version_id: string }[]>`
        SELECT name, published_version_id FROM assistants WHERE id = ${assistant.id}
      `;
      const [draft] = await sql<{ name: string }[]>`
        SELECT name FROM assistant_drafts WHERE assistant_id = ${assistant.id}
      `;
      expect(parent).toMatchObject({ name: "Captured state", published_version_id: version.id });
      expect(draft).toMatchObject({ name: "Unpublished draft edit" });
    } finally {
      await sql.end({ timeout: 2 });
    }

    const repeat = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/versions/${version.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": publish.headers.etag as string },
    });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.headers.etag).toBe(publish.headers.etag);
  });

  it("restores historical Assistant versions by creating a new current version while preserving encrypted secrets", async () => {
    const created = await createAssistant(app, ownerCookie, {
      name: "Restore source",
      runtimeServer: { url: "https://example.com/hook" }, advanced: { serverUrlSecret: "keep-this-secret" },
      tools: [{ id: "browser-id", type: "endCall", name: "Original End", description: "Original", enabled: true }],
    });
    const original = json<any>(created);
    const originalToolId = original.tools[0].id;
    const capture = await captureVersion(app, ownerCookie, original.id, { name: "Safe point" });
    const sourceVersion = json<any>(capture);
    expect(sourceVersion).toMatchObject({ versionNumber: 1, label: "v1", current: false });

    const dbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(dbUrl, { max: 1, prepare: false });
    try {
      const [secretBefore] = await sql<{ server_url_secret_ciphertext: string }[]>`
        SELECT server_url_secret_ciphertext FROM assistant_secrets WHERE assistant_id = ${original.id}
      `;

      const edited = await app.getHttpAdapter().getInstance().inject({
        method: "PATCH", url: `/dashboard/v1/assistants/${original.id}`,
        headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
        payload: {
          name: "Changed later",
          tools: [{ type: "function", name: "Temporary", description: "Temporary", enabled: true, functionName: "temporary" }],
        },
      });
      expect(edited.statusCode).toBe(200);

      const firstRestore = await app.getHttpAdapter().getInstance().inject({
        method: "POST", url: `/dashboard/v1/assistants/${original.id}/versions/${sourceVersion.id}/restore`,
        headers: { cookie: ownerCookie, "if-match": edited.headers.etag as string },
      });
      expect(firstRestore.statusCode).toBe(200);
      const firstBody = json<any>(firstRestore);
      expect(firstBody).toMatchObject({ name: "Restore source", version: "v2" });
      expect(firstBody.tools).toHaveLength(1);
      expect(firstBody.tools[0]).toMatchObject({ type: "endCall", name: "Original End" });
      expect(firstBody.tools[0].id).not.toBe(originalToolId);
      expect(firstBody.advanced.serverUrlSecret).toBe("");
      expect(firstRestore.headers.etag).not.toBe(edited.headers.etag);

      const historyAfterFirstRestore = await app.getHttpAdapter().getInstance().inject({
        method: "GET", url: `/dashboard/v1/assistants/${original.id}/versions`, headers: { cookie: ownerCookie },
      });
      expect(historyAfterFirstRestore.statusCode).toBe(200);
      const firstHistory = json<any[]>(historyAfterFirstRestore);
      expect(firstHistory).toHaveLength(2);
      const restoredV2 = firstHistory.find((entry) => entry.versionNumber === 2);
      const historicalV1 = firstHistory.find((entry) => entry.id === sourceVersion.id);
      expect(restoredV2).toMatchObject({ label: "v2", current: true, snapshotHash: sourceVersion.snapshotHash });
      expect(historicalV1).toMatchObject({ label: "v1", current: false, snapshotHash: sourceVersion.snapshotHash });

      // Restoring the same *historical* source again is intentionally not idempotent: it is
      // a new restore action and therefore becomes a new current immutable version (v3).
      const secondRestore = await app.getHttpAdapter().getInstance().inject({
        method: "POST", url: `/dashboard/v1/assistants/${original.id}/versions/${sourceVersion.id}/restore`,
        headers: { cookie: ownerCookie, "if-match": firstRestore.headers.etag as string },
      });
      expect(secondRestore.statusCode).toBe(200);
      const secondBody = json<any>(secondRestore);
      expect(secondBody.version).toBe("v3");
      expect(secondRestore.headers.etag).not.toBe(firstRestore.headers.etag);
      expect(secondBody.tools[0].id).not.toBe(firstBody.tools[0].id);

      const historyAfterSecondRestore = await app.getHttpAdapter().getInstance().inject({
        method: "GET", url: `/dashboard/v1/assistants/${original.id}/versions`, headers: { cookie: ownerCookie },
      });
      expect(historyAfterSecondRestore.statusCode).toBe(200);
      const secondHistory = json<any[]>(historyAfterSecondRestore);
      expect(secondHistory).toHaveLength(3);
      const currentV3 = secondHistory.find((entry) => entry.versionNumber === 3);
      expect(currentV3).toMatchObject({ label: "v3", current: true, snapshotHash: sourceVersion.snapshotHash });
      expect(secondHistory.filter((entry) => entry.current)).toHaveLength(1);

      // Directly restoring the already-current, byte-identical version is the retry-safe no-op.
      const currentRestore = await app.getHttpAdapter().getInstance().inject({
        method: "POST", url: `/dashboard/v1/assistants/${original.id}/versions/${currentV3.id}/restore`,
        headers: { cookie: ownerCookie, "if-match": secondRestore.headers.etag as string },
      });
      expect(currentRestore.statusCode).toBe(200);
      expect(currentRestore.headers.etag).toBe(secondRestore.headers.etag);
      expect(json<any>(currentRestore).tools[0].id).toBe(secondBody.tools[0].id);

      const [secretAfter] = await sql<{ server_url_secret_ciphertext: string }[]>`
        SELECT server_url_secret_ciphertext FROM assistant_secrets WHERE assistant_id = ${original.id}
      `;
      expect(secretAfter?.server_url_secret_ciphertext).toBe(secretBefore?.server_url_secret_ciphertext);

      const sourceAfterRestores = await app.getHttpAdapter().getInstance().inject({
        method: "GET", url: `/dashboard/v1/assistants/${original.id}/versions/${sourceVersion.id}`,
        headers: { cookie: ownerCookie },
      });
      expect(sourceAfterRestores.statusCode).toBe(200);
      expect(json<any>(sourceAfterRestores).snapshotHash).toBe(sourceVersion.snapshotHash);
      expect(json<any>(sourceAfterRestores).snapshot).toMatchObject({ name: "Restore source" });
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("compares a version with its predecessor and exports the exact integrity-checked secret-free snapshot", async () => {
    const created = await createAssistant(app, ownerCookie, {
      name: "Diff before",
      model: { systemPrompt: "old prompt" },
      advanced: { serverUrlSecret: "must-never-export" },
    });
    const assistant = json<any>(created);
    const v1 = json<any>(await captureVersion(app, ownerCookie, assistant.id, { name: "Before" }));

    const edited = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      payload: { name: "Diff after", model: { systemPrompt: "new prompt" } },
    });
    expect(edited.statusCode).toBe(200);
    const v2 = json<any>(await captureVersion(app, ownerCookie, assistant.id, { name: "After" }));

    const diff = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/assistants/${assistant.id}/versions/${v2.id}/diff`,
      headers: { cookie: ownerCookie },
    });
    expect(diff.statusCode).toBe(200);
    expect(json<any>(diff)).toMatchObject({
      baseVersion: { id: v1.id, label: v1.label },
      targetVersion: { id: v2.id, label: v2.label },
    });
    expect(json<any>(diff).changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "/model/systemPrompt", kind: "changed", before: "old prompt", after: "new prompt" }),
      expect.objectContaining({ path: "/name", kind: "changed", before: "Diff before", after: "Diff after" }),
    ]));
    expect(json<any>(diff).changes.some((change: any) => change.path.includes("serverUrlSecret") || change.path === "/schemaVersion")).toBe(false);

    const firstDiff = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/assistants/${assistant.id}/versions/${v1.id}/diff`,
      headers: { cookie: ownerCookie },
    });
    expect(firstDiff.statusCode).toBe(409);
    expect(json<any>(firstDiff).error.code).toBe("ASSISTANT_VERSION_HAS_NO_PREVIOUS");

    const exported = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/assistants/${assistant.id}/versions/${v2.id}/export`,
      headers: { cookie: ownerCookie },
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers["content-disposition"]).toContain("attachment;");
    expect(exported.headers["cache-control"]).toBe("private, no-store");
    expect(exported.headers["x-content-type-options"]).toBe("nosniff");
    const snapshot = json<any>(exported);
    // V3 is what a publish writes now: it additionally freezes the structured-output artifact
    // plan, which is what makes publishing an empty plan actually detach.
    expect(snapshot).toMatchObject({
      schemaVersion: 3,
      name: "Diff after",
      model: { systemPrompt: "new prompt" },
      artifactPlan: { structuredOutputIds: [], structuredOutputs: [] },
    });
    expect(snapshot.advanced.serverUrlSecret).toBeUndefined();
  });

  it("hides versions across tenant boundaries even when ids are known", async () => {
    const source = await createAssistant(app, ownerCookie, { name: "Tenant-private history" });
    const assistant = json<any>(source);
    const version = json<any>(await captureVersion(app, ownerCookie, assistant.id));
    const attacker = await signup(app, "version-attacker@example.com", "Other Version Org");

    const read = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/versions/${version.id}`, headers: { cookie: attacker.cookie },
    });
    expect(read.statusCode).toBe(404);
    const diff = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/versions/${version.id}/diff`, headers: { cookie: attacker.cookie },
    });
    expect(diff.statusCode).toBe(404);
    const exported = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/versions/${version.id}/export`, headers: { cookie: attacker.cookie },
    });
    expect(exported.statusCode).toBe(404);
    const publish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/versions/${version.id}/publish`, headers: { cookie: attacker.cookie },
    });
    expect(publish.statusCode).toBe(404);
  });

  it("allows metadata edits but the database rejects direct historical snapshot mutation", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Immutable" });
    const assistant = json<any>(created);
    const captured = await captureVersion(app, ownerCookie, assistant.id);
    const version = json<any>(captured);

    const metadata = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH",
      url: `/dashboard/v1/assistants/${assistant.id}/versions/${version.id}`,
      headers: { cookie: ownerCookie },
      payload: { name: "Release 1", description: "Approved" },
    });
    expect(metadata.statusCode).toBe(200);
    expect(json<any>(metadata)).toMatchObject({ name: "Release 1", description: "Approved" });

    const dbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(dbUrl, { max: 1, prepare: false });
    try {
      await expect(sql`UPDATE assistant_versions SET snapshot = ${sql.json({ schemaVersion: 1 })} WHERE id = ${version.id}`).rejects.toBeTruthy();
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("treats a knowledge-base file selected and unselected before publishing as a no-op instead of a phantom version", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "KB round trip" });
    const assistant = json<any>(created);

    const firstPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
    });
    expect(firstPublish.statusCode).toBe(200);
    const first = json<any>(firstPublish);
    expect(first.createdVersion).toBe(true);
    expect(first.version.label).toBe("v1");

    // Selecting a file creates the per-user draft; unselecting empties it but leaves the draft
    // row behind. That surviving row is what used to force a byte-identical v2.
    const selected = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": firstPublish.headers.etag as string },
      payload: { files: [{ id: "file_kb_1", name: "handbook.pdf", size: "12 KB" }] },
    });
    expect(selected.statusCode).toBe(200);

    const unselected = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": selected.headers.etag as string },
      payload: { files: [] },
    });
    expect(unselected.statusCode).toBe(200);

    const republish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": unselected.headers.etag as string },
    });
    expect(republish.statusCode).toBe(200);
    const republished = json<any>(republish);
    expect(republished.createdVersion).toBe(false);
    expect(republished.version.id).toBe(first.version.id);
    expect(republished.version.label).toBe("v1");

    const history = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/versions`, headers: { cookie: ownerCookie },
    });
    expect(json<any[]>(history).map((version: any) => version.label)).toEqual(["v1"]);

    // The no-op consumes the draft, so the editor stops reporting unpublished changes against a
    // version that already matches it.
    const diff = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/draft/diff`, headers: { cookie: ownerCookie },
    });
    expect(diff.statusCode).toBe(200);
    expect(json<any>(diff).hasDraft).toBe(false);

    // Consuming the draft drops the effective revision back to the Assistant's own, so the
    // caller publishes again against the ETag this response returned and converges on the same
    // no-op rather than accumulating versions.
    const retry = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": republish.headers.etag as string },
    });
    expect(retry.statusCode).toBe(200);
    expect(json<any>(retry).createdVersion).toBe(false);
    expect(json<any>(retry).version.id).toBe(first.version.id);
  });

  it("still publishes a version when only the pending server secret changed, since the snapshot never carries it", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Secret rotation" });
    const assistant = json<any>(created);

    const firstPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
    });
    expect(firstPublish.statusCode).toBe(200);
    expect(json<any>(firstPublish).createdVersion).toBe(true);

    // `serverUrlSecret` is stripped out of stored `advanced`, so these bytes are identical to v1.
    const rotated = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": firstPublish.headers.etag as string },
      payload: { advanced: { serverUrlSecret: "rotated-signing-secret" } },
    });
    expect(rotated.statusCode).toBe(200);

    const republish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": rotated.headers.etag as string },
    });
    expect(republish.statusCode).toBe(200);
    expect(json<any>(republish).createdVersion).toBe(true);

    const dbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(dbUrl, { max: 1, prepare: false });
    try {
      const rows = await sql`SELECT assistant_id FROM assistant_secrets WHERE assistant_id = ${assistant.id}`;
      expect(rows).toHaveLength(1);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("still publishes a version when only a Runtime Server header value changed, since the snapshot carries names only", async () => {
    const created = await createAssistant(app, ownerCookie, { name: "Header rotation" });
    const assistant = json<any>(created);

    const configured = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      payload: { runtimeServer: { url: "https://example.com/hook", headers: [{ name: "X-Api-Key", value: "original-value" }] } },
    });
    expect(configured.statusCode).toBe(200);

    const firstPublish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": configured.headers.etag as string },
    });
    expect(firstPublish.statusCode).toBe(200);
    expect(json<any>(firstPublish).createdVersion).toBe(true);

    // Same header NAME, new value: `headerNames` is all the snapshot records, so the bytes match.
    const rotated = await app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
      headers: { cookie: ownerCookie, "if-match": firstPublish.headers.etag as string },
      payload: { runtimeServer: { headers: [{ name: "X-Api-Key", value: "rotated-value" }] } },
    });
    expect(rotated.statusCode).toBe(200);

    const republish = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: ownerCookie, "if-match": rotated.headers.etag as string },
    });
    expect(republish.statusCode).toBe(200);
    expect(json<any>(republish).createdVersion).toBe(true);

    const dbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(dbUrl, { max: 1, prepare: false });
    try {
      const rows = await sql`
        SELECT value_ciphertext AS c FROM assistant_runtime_server_headers WHERE assistant_id = ${assistant.id}`;
      expect(rows).toHaveLength(1);
      expect(String(rows[0]?.c)).not.toContain("rotated-value");
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  describe("model catalogue gate (M2A)", () => {
    const inject = (options: Record<string, unknown>) => app.getHttpAdapter().getInstance().inject(options as never);
    const versionsOf = async (assistantId: string) =>
      json<any[]>(await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}/versions`, headers: { cookie: ownerCookie } }));
    const etagOf = async (assistantId: string) =>
      (await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie: ownerCookie } })).headers.etag as string;

    it("refuses to publish a model the provider does not offer, naming the field, and mints no version", async () => {
      // A display name is what the dashboard used to save; OpenAI would have refused it mid-Call.
      const created = await createAssistant(app, ownerCookie, { name: "Display-name model", model: { provider: "openai", model: "GPT-5.5" } });
      const assistant = json<any>(created);

      const refused = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      });
      expect(refused.statusCode).toBe(422);
      expect(json<any>(refused).error).toMatchObject({
        code: "MODEL_NOT_IN_CATALOG",
        details: { field: "model.model", provider: "openai", model: "GPT-5.5", catalogue: "/dashboard/v1/catalog/models?kind=model&provider=openai" },
      });
      expect(await versionsOf(assistant.id)).toHaveLength(0);

      // Saving stays allowed -- editing is never blocked -- and the fixed model publishes.
      const fixed = await inject({
        method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
        headers: { cookie: ownerCookie, "if-match": await etagOf(assistant.id) },
        payload: { model: { model: "gpt-4o" } },
      });
      expect(fixed.statusCode).toBe(200);
      const published = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: ownerCookie, "if-match": fixed.headers.etag as string },
      });
      expect(published.statusCode).toBe(200);
      expect(json<any>(published).createdVersion).toBe(true);
    });

    it("publishes any model id for a provider whose list accepts unlisted values", async () => {
      const created = await createAssistant(app, ownerCookie, {
        name: "Custom endpoint model", model: { provider: "custom-llm", model: "acme-finetune-v7" },
      });
      const assistant = json<any>(created);
      const published = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      });
      expect(published.statusCode).toBe(200);
    });

    it("refuses to publish a transcriber model or language the provider does not offer (M2C)", async () => {
      // A display name on a closed-list provider: exactly what the transcriber picker used to save.
      const created = await createAssistant(app, ownerCookie, {
        name: "Display-name transcriber",
        transcriber: { provider: "gladia", model: "Solaria 1", language: "Klingon" },
      });
      const assistant = json<any>(created);
      const refused = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      });
      expect(refused.statusCode).toBe(422);
      expect(json<any>(refused).error).toMatchObject({
        code: "TRANSCRIBER_NOT_IN_CATALOG",
        details: {
          issues: [
            { field: "transcriber.model", provider: "gladia", value: "Solaria 1" },
            { field: "transcriber.language", provider: "gladia", value: "Klingon" },
          ],
          catalogue: "/dashboard/v1/catalog/models?kind=transcriber&provider=gladia",
        },
      });
      expect(await versionsOf(assistant.id)).toHaveLength(0);
    });

    it("refuses to publish a voice or fallback voice the provider does not offer, then publishes a real one (M2D)", async () => {
      // "clara" is one of the named Acalys voices the dashboard used to save under any provider.
      const created = await createAssistant(app, ownerCookie, {
        name: "Unoffered voice",
        voice: {
          provider: "deepgram",
          voiceId: "clara",
          name: "Clara",
          fallbackPlan: { voices: [{ provider: "openai", voiceId: "alloy", name: "Alloy", model: "TTS 1 HD" }] },
        },
      });
      expect(created.statusCode).toBe(201);
      const assistant = json<any>(created);
      const refused = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      });
      expect(refused.statusCode).toBe(422);
      expect(json<any>(refused).error).toMatchObject({
        code: "VOICE_NOT_IN_CATALOG",
        details: {
          issues: [
            { field: "voice.voiceId", provider: "deepgram", value: "clara" },
            { field: "voice.fallbackPlan.voices[0].model", provider: "openai", value: "TTS 1 HD" },
          ],
        },
      });
      expect(await versionsOf(assistant.id)).toHaveLength(0);

      const fixed = await inject({
        method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/voice`,
        headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
        payload: {
          voiceId: "thalia",
          name: "Thalia",
          fallbackPlan: { voices: [{ provider: "openai", voiceId: "alloy", name: "Alloy", model: "gpt-4o-mini-tts" }] },
        },
      });
      expect(fixed.statusCode).toBe(200);
      const published = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: ownerCookie, "if-match": fixed.headers.etag as string },
      });
      expect(published.statusCode).toBe(200);
      expect(await versionsOf(assistant.id)).toHaveLength(1);
    });

    it("refuses to publish model settings outside the provider's range, naming each (M2E)", async () => {
      // Saved without complaint -- the save schema stays wide so older configuration remains
      // editable -- and refused only when a publish would make it run.
      const created = await createAssistant(app, ownerCookie, {
        name: "Out-of-range settings",
        model: { provider: "anthropic", model: "claude-3-5-sonnet-20241022", temperature: 1.5, maxTokens: 20 },
      });
      expect(created.statusCode).toBe(201);
      const assistant = json<any>(created);
      const refused = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      });
      expect(refused.statusCode).toBe(422);
      expect(json<any>(refused).error).toMatchObject({
        code: "MODEL_PARAMETER_OUT_OF_RANGE",
        details: {
          issues: [
            { field: "model.temperature", provider: "anthropic", value: 1.5, minimum: 0, maximum: 1 },
            { field: "model.maxTokens", provider: "anthropic", value: 20, minimum: 50, maximum: 10_000 },
          ],
        },
      });
      expect(await versionsOf(assistant.id)).toHaveLength(0);
    });

    it("refuses to first-publish or restore a checkpoint captured with an unlisted model", async () => {
      const created = await createAssistant(app, ownerCookie, { name: "Checkpoint gate", model: { provider: "openai", model: "gpt-4o" } });
      const assistant = json<any>(created);
      const first = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      });
      expect(first.statusCode).toBe(200);

      const broken = await inject({
        method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}`,
        headers: { cookie: ownerCookie, "if-match": first.headers.etag as string },
        payload: { model: { provider: "anthropic", model: "Claude Opus 4.5" } },
      });
      expect(broken.statusCode).toBe(200);
      // Capturing a checkpoint is history, not a publish, so it is allowed.
      const checkpoint = await captureVersion(app, ownerCookie, assistant.id, { name: "Unlisted model checkpoint" });
      expect(checkpoint.statusCode).toBe(201);
      const checkpointId = json<any>(checkpoint).id;

      const publishCheckpoint = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/versions/${checkpointId}/publish`,
        headers: { cookie: ownerCookie, "if-match": await etagOf(assistant.id) },
      });
      expect(publishCheckpoint.statusCode).toBe(422);
      expect(json<any>(publishCheckpoint).error.code).toBe("MODEL_NOT_IN_CATALOG");

      const restoreCheckpoint = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/versions/${checkpointId}/restore`,
        headers: { cookie: ownerCookie, "if-match": await etagOf(assistant.id) },
      });
      expect(restoreCheckpoint.statusCode).toBe(422);
      expect(json<any>(restoreCheckpoint).error.code).toBe("MODEL_NOT_IN_CATALOG");

      // Neither refusal minted a version or moved the published pointer.
      const versions = await versionsOf(assistant.id);
      expect(versions).toHaveLength(2);
      expect(versions.find((version) => version.current)?.id).toBe(json<any>(first).version.id);
    });

    it("keeps a version published before the gate re-publishable as the current pointer", async () => {
      // Decision 1: an already-published version keeps working. Such a version cannot be minted
      // through the API any more, so it is inserted the way a pre-M2A deployment would hold it --
      // with a genuine content hash, so the integrity check passes exactly as it would in production.
      const { assistantVersionSnapshotHash } = await import("../../src/modules/assistants/assistant-version-integrity.js");
      const created = await createAssistant(app, ownerCookie, { name: "Legacy published", model: { provider: "openai", model: "gpt-4o" } });
      const assistant = json<any>(created);
      const first = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
        headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      });
      expect(first.statusCode).toBe(200);
      const firstVersion = json<any>(first).version;
      const detail = json<any>(await inject({
        method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/versions/${firstVersion.id}`, headers: { cookie: ownerCookie },
      }));
      const legacySnapshot = { ...detail.snapshot, model: { ...detail.snapshot.model, model: "GPT-5.5" } };

      const dbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
      if (!dbUrl) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
      const sql = postgres(dbUrl, { max: 1, prepare: false });
      const legacyId = `asstv_legacy_${Date.now()}`;
      try {
        const [owner] = await sql<{ org_id: string }[]>`SELECT org_id FROM assistants WHERE id = ${assistant.id}`;
        await sql`
          INSERT INTO assistant_versions (id, org_id, assistant_id, version_number, label, name, description, source_revision,
                                          snapshot_schema_version, snapshot, snapshot_hash, published_at, created_at, updated_at)
          VALUES (${legacyId}, ${owner!.org_id}, ${assistant.id}, 2, 'v2', 'Published before the gate', '', 1,
                  ${legacySnapshot.schemaVersion}, ${sql.json(legacySnapshot)}, ${assistantVersionSnapshotHash(legacySnapshot)},
                  now(), now(), now())
        `;
      } finally {
        await sql.end({ timeout: 2 });
      }

      const repoint = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/versions/${legacyId}/publish`,
        headers: { cookie: ownerCookie, "if-match": await etagOf(assistant.id) },
      });
      expect(repoint.statusCode).toBe(200);
      expect((await versionsOf(assistant.id)).find((version) => version.current)?.id).toBe(legacyId);
    });
  });
});
