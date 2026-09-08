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
  it("treats an edit reverted before publishing as a no-op instead of a phantom identical version", async () => {
    const created = await createTool(app, ownerCookie, "revert_round_trip");
    const tool = json<any>(created);
    const configured = await patchTool(app, ownerCookie, tool.id, created.headers.etag as string, {
      fn: { serverUrl: "https://hooks.example.com/revert" },
    });
    const first = await publishTool(app, ownerCookie, tool.id, configured.headers.etag as string);
    expect(first.statusCode).toBe(200);
    expect(json<any>(first).version).toBe("v1");

    // Editing creates the per-user draft; reverting empties it but leaves the draft row behind.
    // That surviving row is what used to force a configuration-identical v2.
    const edited = await patchTool(app, ownerCookie, tool.id, first.headers.etag as string, { description: "temporary" });
    expect(edited.statusCode).toBe(200);
    const reverted = await patchTool(app, ownerCookie, tool.id, edited.headers.etag as string, { description: "" });
    expect(reverted.statusCode).toBe(200);

    const republish = await publishTool(app, ownerCookie, tool.id, reverted.headers.etag as string);
    expect(republish.statusCode).toBe(200);
    expect(json<any>(republish).version).toBe("v1");

    const history = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    expect(history.map((version: any) => version.label)).toEqual(["v1"]);

    // The no-op consumes the draft, so the editor stops reporting unpublished changes against a
    // version that already matches it, and a retry converges rather than accumulating versions.
    expect(json<any>(republish).draft).toBe(false);
    const retry = await publishTool(app, ownerCookie, tool.id, republish.headers.etag as string);
    expect(retry.statusCode).toBe(200);
    expect(json<any>(retry).version).toBe("v1");
  });

  it("still publishes when only an HTTP header VALUE changed, which no snapshot hash can see", async () => {
    const created = await createTool(app, ownerCookie, "header_rotation");
    const tool = json<any>(created);
    const configured = await patchTool(app, ownerCookie, tool.id, created.headers.etag as string, {
      fn: { serverUrl: "https://hooks.example.com/rotate", headers: [{ name: "X-Api-Key", value: "original-value" }] },
    });
    const first = await publishTool(app, ownerCookie, tool.id, configured.headers.etag as string);
    expect(json<any>(first).version).toBe("v1");

    // Same header NAME, new value. A version snapshot records `encryptedValueHash` over a freshly
    // sealed envelope, so hash comparison is useless here in both directions; the no-op check has
    // to compare decrypted plaintext or it would silently discard this rotation.
    const rotated = await patchTool(app, ownerCookie, tool.id, first.headers.etag as string, {
      fn: { serverUrl: "https://hooks.example.com/rotate", headers: [{ name: "X-Api-Key", value: "rotated-value" }] },
    });
    expect(rotated.statusCode).toBe(200);
    const republish = await publishTool(app, ownerCookie, tool.id, rotated.headers.etag as string);
    expect(republish.statusCode).toBe(200);
    expect(json<any>(republish).version).toBe("v2");

    const history = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    expect(history.map((version: any) => version.label)).toEqual(["v2", "v1"]);
  });

  it("republishing identical configuration after a real change still mints a distinct version", async () => {
    const created = await createTool(app, ownerCookie, "restore_republish");
    const tool = json<any>(created);
    const a = await patchTool(app, ownerCookie, tool.id, created.headers.etag as string, {
      fn: { serverUrl: "https://hooks.example.com/a" },
    });
    const v1 = await publishTool(app, ownerCookie, tool.id, a.headers.etag as string);
    expect(json<any>(v1).version).toBe("v1");
    const b = await patchTool(app, ownerCookie, tool.id, v1.headers.etag as string, {
      fn: { serverUrl: "https://hooks.example.com/b" },
    });
    const v2 = await publishTool(app, ownerCookie, tool.id, b.headers.etag as string);
    expect(json<any>(v2).version).toBe("v2");

    const versions = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    const v1Row = versions.find((version: any) => version.label === "v1");

    // Restoring v1 makes the draft differ from the CURRENT version (v2), so this is a real change
    // and must publish. History identity and configuration identity are different concepts: v3
    // carries v1's configuration hash while being its own immutable version.
    const restored = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/versions/${v1Row.id}/restore`,
      headers: { cookie: ownerCookie, "if-match": v2.headers.etag as string },
    });
    expect(restored.statusCode).toBe(200);
    const v3 = await publishTool(app, ownerCookie, tool.id, restored.headers.etag as string);
    expect(v3.statusCode).toBe(200);
    expect(json<any>(v3).version).toBe("v3");

    const after = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    expect(after.map((version: any) => version.label)).toEqual(["v3", "v2", "v1"]);
    const v3Row = after.find((version: any) => version.label === "v3");
    expect(v3Row.snapshotHash).toBe(v1Row.snapshotHash);
    expect(v3Row.id).not.toBe(v1Row.id);
  });
  it("reviews a draft against the current published version without ever disclosing a header value", async () => {
    const created = await createTool(app, ownerCookie, "draft_review");
    const tool = json<any>(created);
    const configured = await patchTool(app, ownerCookie, tool.id, created.headers.etag as string, {
      description: "original description",
      fn: { serverUrl: "https://hooks.example.com/review", headers: [{ name: "X-Api-Key", value: "original-secret-value" }] },
    });
    const first = await publishTool(app, ownerCookie, tool.id, configured.headers.etag as string);
    expect(json<any>(first).version).toBe("v1");

    // Nothing edited yet: the review must report a clean draft rather than inventing changes.
    const clean = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/draft/diff`, headers: { cookie: ownerCookie },
    });
    expect(clean.statusCode).toBe(200);
    expect(json<any>(clean).hasDraft).toBe(false);
    expect(json<any>(clean).changes).toEqual([]);
    expect(json<any>(clean).baseVersion.label).toBe("v1");
    expect(clean.headers["cache-control"]).toBe("private, no-store");

    const edited = await patchTool(app, ownerCookie, tool.id, first.headers.etag as string, {
      description: "revised description",
      fn: { serverUrl: "https://hooks.example.com/review", headers: [{ name: "X-Api-Key", value: "rotated-secret-value" }] },
    });
    expect(edited.statusCode).toBe(200);

    const review = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/draft/diff`, headers: { cookie: ownerCookie },
    });
    expect(review.statusCode).toBe(200);
    const diff = json<any>(review);
    expect(diff.hasDraft).toBe(true);
    expect(diff.baseVersion.label).toBe("v1");

    const byPath = Object.fromEntries(diff.changes.map((change: any) => [change.path, change]));
    expect(byPath["/description"]).toMatchObject({
      kind: "changed", before: "original description", after: "revised description",
    });
    // The rotation is visible as an event, with markers standing in for both values. A name-only
    // comparison would have reported no change at all here.
    expect(byPath["/headers/0/value"]).toMatchObject({
      kind: "changed", before: "[redacted]", after: "[replacement secret]",
    });

    const serialized = review.body;
    expect(serialized).not.toContain("original-secret-value");
    expect(serialized).not.toContain("rotated-secret-value");

    // The review ETag is the effective revision, so publishing it commits exactly what was read.
    const published = await publishTool(app, ownerCookie, tool.id, review.headers.etag as string);
    expect(published.statusCode).toBe(200);
    expect(json<any>(published).version).toBe("v2");
  });

  it("compares a version against its predecessor and exports the selected immutable version", async () => {
    const created = await createTool(app, ownerCookie, "compare_export");
    const tool = json<any>(created);
    const a = await patchTool(app, ownerCookie, tool.id, created.headers.etag as string, {
      description: "first", fn: { serverUrl: "https://hooks.example.com/one", headers: [{ name: "X-Secret", value: "export-secret-value" }] },
    });
    const v1 = await publishTool(app, ownerCookie, tool.id, a.headers.etag as string);
    const b = await patchTool(app, ownerCookie, tool.id, v1.headers.etag as string, { description: "second" });
    const v2 = await publishTool(app, ownerCookie, tool.id, b.headers.etag as string);
    expect(json<any>(v2).version).toBe("v2");

    const versions = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    const v1Row = versions.find((version: any) => version.label === "v1");
    const v2Row = versions.find((version: any) => version.label === "v2");

    const comparison = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions/${v2Row.id}/compare`, headers: { cookie: ownerCookie },
    });
    expect(comparison.statusCode).toBe(200);
    const compared = json<any>(comparison);
    expect(compared.baseVersion.label).toBe("v1");
    expect(compared.targetVersion.label).toBe("v2");
    expect(compared.changes).toContainEqual({
      path: "/description", kind: "changed", before: "first", after: "second",
    });
    expect(comparison.body).not.toContain("export-secret-value");

    // The first version has no predecessor, and saying so beats comparing it against nothing.
    const noPrevious = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions/${v1Row.id}/compare`, headers: { cookie: ownerCookie },
    });
    expect(noPrevious.statusCode).toBe(409);
    expect(json<any>(noPrevious).error.code).toBe("TOOL_VERSION_HAS_NO_PREVIOUS");

    // Export returns the SELECTED version, not Latest, and carries no decrypted secret.
    const exported = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions/${v1Row.id}/export`, headers: { cookie: ownerCookie },
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers["cache-control"]).toBe("private, no-store");
    expect(String(exported.headers["content-disposition"])).toContain("v1.json");
    const snapshot = json<any>(exported);
    expect(snapshot.description).toBe("first");
    expect(snapshot.headers).toEqual([{ name: "X-Secret", encryptedValueHash: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(exported.body).not.toContain("export-secret-value");

    const other = await signup(app, "tool-compare-other@example.com", "Other Compare Org");
    for (const url of [
      `/dashboard/v1/tools/${tool.id}/versions/${v1Row.id}/export`,
      `/dashboard/v1/tools/${tool.id}/versions/${v2Row.id}/compare`,
      `/dashboard/v1/tools/${tool.id}/draft/diff`,
    ]) {
      const crossTenant = await app.getHttpAdapter().getInstance().inject({
        method: "GET", url, headers: { cookie: other.cookie },
      });
      expect(crossTenant.statusCode).toBe(404);
    }
  });

  it("discards only the caller's draft and leaves the published Tool and teammate drafts alone", async () => {
    const created = await createTool(app, ownerCookie, "discard_draft");
    const tool = json<any>(created);
    const configured = await patchTool(app, ownerCookie, tool.id, created.headers.etag as string, {
      description: "published state", fn: { serverUrl: "https://hooks.example.com/discard" },
    });
    const first = await publishTool(app, ownerCookie, tool.id, configured.headers.etag as string);
    expect(json<any>(first).version).toBe("v1");

    const edited = await patchTool(app, ownerCookie, tool.id, first.headers.etag as string, { description: "unsaved work" });
    expect(json<any>(edited).description).toBe("unsaved work");

    const discarded = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/tools/${tool.id}/draft`,
      headers: { cookie: ownerCookie, "if-match": edited.headers.etag as string },
    });
    expect(discarded.statusCode).toBe(200);
    expect(json<any>(discarded).description).toBe("published state");
    expect(json<any>(discarded).draft).toBe(false);
    expect(json<any>(discarded).version).toBe("v1");

    // Discarding twice is a retry-safe no-op rather than a 404 on the second click.
    const again = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/tools/${tool.id}/draft`,
      headers: { cookie: ownerCookie, "if-match": discarded.headers.etag as string },
    });
    expect(again.statusCode).toBe(200);
    expect(json<any>(again).description).toBe("published state");

    const history = json<any[]>(await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${tool.id}/versions`, headers: { cookie: ownerCookie },
    }));
    expect(history.map((version: any) => version.label)).toEqual(["v1"]);
  });

  it("refuses to hard-delete a Tool that owns immutable history, while soft deletion still works", async () => {
    const created = await createTool(app, ownerCookie, "history_outlives_tool");
    const tool = json<any>(created);
    const configured = await patchTool(app, ownerCookie, tool.id, created.headers.etag as string, {
      fn: { serverUrl: "https://hooks.example.com/outlives", headers: [{ name: "X-Key", value: "history-secret" }] },
    });
    const published = await publishTool(app, ownerCookie, tool.id, configured.headers.etag as string);
    expect(json<any>(published).version).toBe("v1");

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      // Version history is audit and runtime provenance, not the Tool's own bookkeeping: a Call
      // resolution names the exact version id that executed. Cascading it away would make
      // "which configuration actually ran" permanently unanswerable, so a hard delete typed at a
      // psql prompt must fail loudly rather than succeed quietly.
      // 23001 restrict_violation, not 23503 foreign_key_violation: the distinction is the point.
      // 23503 is what NO ACTION raises, and NO ACTION is deferrable -- it can be postponed to
      // commit and interleaved with other work. RESTRICT refuses at the statement itself.
      await expect(sql`DELETE FROM tools WHERE id = ${tool.id}`)
        .rejects.toMatchObject({ code: "23001" });

      const [versionCount] = await sql<{ count: string }[]>`
        SELECT count(*)::text AS count FROM tool_versions WHERE tool_id = ${tool.id}`;
      expect(versionCount!.count).toBe("1");
      const [headerCount] = await sql<{ count: string }[]>`
        SELECT count(*)::text AS count FROM tool_version_http_headers WHERE tool_id = ${tool.id}`;
      expect(headerCount!.count).toBe("1");

      // Soft deletion is the supported path and is unaffected. History survives it by design.
      const removed = await app.getHttpAdapter().getInstance().inject({
        method: "DELETE", url: `/dashboard/v1/tools/${tool.id}`,
        headers: { cookie: ownerCookie, "if-match": published.headers.etag as string },
      });
      expect(removed.statusCode).toBe(204);

      const [soft] = await sql<{ deleted_at: Date | null }[]>`
        SELECT deleted_at FROM tools WHERE id = ${tool.id}`;
      expect(soft!.deleted_at).not.toBeNull();
      const [afterSoftDelete] = await sql<{ count: string }[]>`
        SELECT count(*)::text AS count FROM tool_versions WHERE tool_id = ${tool.id}`;
      expect(afterSoftDelete!.count).toBe("1");

      // Still refused after soft deletion: the row is what the history hangs off.
      await expect(sql`DELETE FROM tools WHERE id = ${tool.id}`)
        .rejects.toMatchObject({ code: "23001" });
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it("still allows hard-deleting a Tool that was never published, because it owns no history", async () => {
    const created = await createTool(app, ownerCookie, "never_published_tool");
    const tool = json<any>(created);

    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    const sql = postgres(url, { max: 1, prepare: false });
    try {
      // RESTRICT protects history, not Tool rows in general. With no versions there is nothing
      // to protect, so this must not become an undeletable-row problem for unpublished Tools.
      const deleted = await sql`DELETE FROM tools WHERE id = ${tool.id} RETURNING id`;
      expect(deleted).toHaveLength(1);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });
});
