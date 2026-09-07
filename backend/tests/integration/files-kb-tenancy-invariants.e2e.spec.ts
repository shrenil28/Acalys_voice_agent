import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";
import { initiateUpload, json, signup, uploadFile } from "../helpers/files-kb-fixtures.js";

/**
 * Tenant isolation and database invariants, attacked directly.
 *
 * The API-level half proves a caller cannot reach another organization's resources. The
 * direct-SQL half proves the same thing about a caller who is not going through the API at
 * all -- a bug in a service, a migration script, a future feature that forgets a WHERE
 * clause. Only the second kind of test can distinguish "the service checks" from "the
 * database refuses", and the whole schema was designed for the latter.
 */
describe.sequential("files + knowledge base tenancy and invariants", () => {
  let app: NestFastifyApplication;
  let consumer: FileIngestionConsumer;
  let sql: ReturnType<typeof postgres>;
  let alice: { cookie: string; orgId: string };
  let mallory: { cookie: string; orgId: string };
  let aliceFile: any;

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const drain = async (rounds = 5) => {
    for (let i = 0; i < rounds; i += 1) await consumer.runOnce("test-worker");
  };
  /** The SQLSTATE and constraint a rejected statement reported, as evidence. */
  const rejection = async (statement: () => Promise<unknown>) => {
    try {
      await statement();
      return null;
    } catch (error) {
      const pg = error as { code?: string; constraint_name?: string; message?: string };
      return { code: pg.code, constraint: pg.constraint_name, message: pg.message };
    }
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    consumer = app.get(FileIngestionConsumer);
    sql = postgres(process.env.DATABASE_URL!, { max: 3, prepare: false });

    const a = await signup(app, "alice@example.com", "Alice Org");
    const m = await signup(app, "mallory@example.com", "Mallory Org");
    alice = { cookie: a.cookie, orgId: a.body.organization.id };
    mallory = { cookie: m.cookie, orgId: m.body.organization.id };

    aliceFile = await uploadFile(app, alice.cookie, "alice-private.md", "Alice's confidential pricing policy.");
    await drain();
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("gives a foreign resource and a nonexistent one the same answer", async () => {
    const foreignFile = await inject({ method: "GET", url: `/dashboard/v1/files/${aliceFile.id}`, headers: { cookie: mallory.cookie } });
    const missingFile = await inject({ method: "GET", url: "/dashboard/v1/files/file_01hzzzzzzzzzzzzzzzzzzzzzzz", headers: { cookie: mallory.cookie } });

    // Identical status AND identical body. A different error code, message or shape would
    // let an attacker distinguish "exists but is not yours" from "does not exist".
    expect(foreignFile.statusCode).toBe(404);
    expect(missingFile.statusCode).toBe(404);
    expect(json<any>(foreignFile).error.code).toBe(json<any>(missingFile).error.code);
  });

  it("refuses every cross-organization mutation of a file", async () => {
    for (const request of [
      { method: "DELETE", url: `/dashboard/v1/files/${aliceFile.id}` },
      { method: "POST", url: `/dashboard/v1/files/${aliceFile.id}/ingestion/retry` },
      { method: "GET", url: `/dashboard/v1/files/${aliceFile.id}/content` },
    ]) {
      const response = await inject({ ...request, headers: { cookie: mallory.cookie } });
      expect(response.statusCode).toBe(404);
    }
    // Alice's file is untouched by any of it.
    const still = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${aliceFile.id}`, headers: { cookie: alice.cookie } }));
    expect(still.status).toBe("ready");
  });

  /**
   * Tenancy for a Knowledge Base is RETRIEVAL-side, not referential.
   *
   * A Knowledge Base is a list of file ids inside a Query Tool's JSON configuration, and no
   * foreign key can constrain JSON. So the guarantee is not "a foreign id cannot be stored"
   * -- it can be, by anyone who can edit that Tool -- it is "a foreign id retrieves
   * nothing", because every retrieval query joins `files` on `org_id`. That is the property
   * worth testing, and it holds without any validation step at all.
   */
  it("retrieves nothing for a foreign file id named in a knowledge base", async () => {
    const query = await inject({
      method: "POST", url: "/dashboard/v1/knowledge-base/query",
      headers: { cookie: mallory.cookie },
      payload: { fileIds: [aliceFile.id], query: "confidential pricing policy" },
    });

    expect(query.statusCode).toBe(200);
    const body = json<any>(query);
    // Alice's document is indexed and would match this query in her own organization.
    expect(body.results).toEqual([]);
    expect(body.scannedChunks).toBe(0);
    // Reported as not_found -- the same reason a genuinely nonexistent id gets, so the
    // response cannot be used to prove Alice's file is real.
    expect(body.unavailableFiles).toEqual([{ id: aliceFile.id, reason: "not_found" }]);

    const missing = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/knowledge-base/query",
      headers: { cookie: mallory.cookie },
      payload: { fileIds: ["file_01hzzzzzzzzzzzzzzzzzzzzzzz"], query: "confidential pricing policy" },
    }));
    expect(missing.unavailableFiles[0].reason).toBe(body.unavailableFiles[0].reason);
  });

  /**
   * The org predicate INSIDE the search scope, tested at the index rather than the API.
   *
   * Through HTTP this is unreachable: `resolveFileSet` filters by organization first, so a
   * foreign id never reaches the index at all -- which is exactly why a mutation removing
   * the predicate survived the API-level test. It is defence in depth, and defence in depth
   * that nothing exercises is indistinguishable from defence that was deleted.
   */
  it("returns nothing when the index itself is asked for another organization's files", async () => {
    const { ExactVectorIndex } = await import("../../src/modules/knowledge-bases/index/exact-vector-index.js");
    const { DeterministicEmbeddingProvider } = await import(
      "../../src/modules/knowledge-bases/embeddings/deterministic-embedding-provider.js");
    const { normalizeVector } = await import("../../src/modules/knowledge-bases/embeddings/embedding-provider.js");
    const { Database } = await import("../../src/common/db/database.js");

    const provider = new DeterministicEmbeddingProvider("acalys-hash-v1", 256);
    const index = new ExactVectorIndex(app.get(Database));
    const { vectors } = await provider.embed(["confidential pricing policy"]);
    const request = {
      fileIds: [aliceFile.id], modelKey: provider.modelKey, dimensions: 256,
      query: normalizeVector(vectors[0]!), topK: 5,
    };

    // Alice's own organization finds it, which is what makes the next assertion meaningful.
    const owned = await index.search({ ...request, orgId: alice.orgId });
    expect(owned.hits.length).toBeGreaterThan(0);

    const foreign = await index.search({ ...request, orgId: mallory.orgId });
    expect(foreign.hits).toEqual([]);
    expect(foreign.scannedChunks).toBe(0);
  });

  it("refuses a file that claims to be ready with fewer vectors than chunks", async () => {
    // `ready` means searchable, not merely parsed. A file with half its embeddings would be
    // silently half-retrievable, and nothing in a status string would say so.
    const result = await rejection(() => sql`
      UPDATE files SET embedded_chunk_count = GREATEST(chunk_count - 1, 0)
       WHERE id = ${aliceFile.id}`);
    expect(result?.code).toBe("23514");
    expect(result?.constraint).toBe("files_ready_index_evidence_chk");

    const missingModel = await rejection(() => sql`
      UPDATE files SET embedding_model_key = NULL WHERE id = ${aliceFile.id}`);
    expect(missingModel?.code).toBe("23514");
    expect(missingModel?.constraint).toBe("files_ready_index_evidence_chk");
  });

  it("retrieves the same file for the organization that owns it", async () => {
    // The control for the test above: without this, an empty result would prove nothing,
    // because it could just mean retrieval is broken for everyone.
    const query = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/knowledge-base/query",
      headers: { cookie: alice.cookie },
      payload: { fileIds: [aliceFile.id], query: "confidential pricing policy" },
    }));
    expect(query.results.length).toBeGreaterThan(0);
    expect(query.results[0].fileId).toBe(aliceFile.id);
    expect(query.unavailableFiles).toEqual([]);
  });

  it("never returns an embedding vector, only the chunk a human can read", async () => {
    const query = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/knowledge-base/query",
      headers: { cookie: alice.cookie },
      payload: { fileIds: [aliceFile.id], query: "pricing" },
    }));
    const serialized = JSON.stringify(query);
    expect(serialized).not.toContain("embedding");
    expect(serialized).not.toContain("modelKey");
    for (const hit of query.results) {
      expect(Object.keys(hit).sort()).toEqual(
        ["chunkIndex", "content", "fileId", "fileName", "pageEnd", "pageStart", "score"]);
    }
  });

  it("refuses to mark a file ready without the evidence that ingestion produced it", async () => {
    const body = Buffer.from("not yet ingested", "utf8");
    const initiated = json<any>(await initiateUpload(app, alice.cookie, { filename: "premature.txt", body }));
    await inject({
      method: "PUT", url: `/dashboard/v1/files/${initiated.id}/content`,
      headers: { cookie: alice.cookie, "content-type": "application/octet-stream" }, payload: body,
    });

    // Straight from `uploaded` to `ready`, skipping processing entirely.
    const skipped = await rejection(() => sql`
      UPDATE files SET status = 'ready', ready_at = clock_timestamp() WHERE id = ${initiated.id}`);
    expect(skipped?.code).toBe("23514");
    expect(skipped?.message).toContain("Illegal file lifecycle transition uploaded -> ready");

    // Even taking the legal route through `processing`, `ready` still needs its evidence.
    await sql`UPDATE files SET status = 'processing', processing_version = 1 WHERE id = ${initiated.id}`;
    const unevidenced = await rejection(() => sql`
      UPDATE files SET status = 'ready', ready_at = clock_timestamp() WHERE id = ${initiated.id}`);
    expect(unevidenced?.code).toBe("23514");
    expect(unevidenced?.constraint).toBe("files_ready_evidence_chk");
  });

  it("refuses a storage key that does not belong to the row that owns it", async () => {
    const result = await rejection(() => sql`
      INSERT INTO files (id, org_id, name, original_filename, storage_provider, storage_key,
                         mime_type, declared_mime_type, status, upload_expires_at)
      VALUES (${`file_evil${Date.now()}`}, ${mallory.orgId}, 'stolen', 'stolen.txt', 'filesystem',
              ${`org/${alice.orgId}/files/${aliceFile.id}/00000000000000000000000000000000`},
              'text/plain', 'text/plain', 'awaiting_upload', clock_timestamp() + interval '1 hour')`);

    expect(result?.code).toBe("23514");
    expect(result?.constraint).toBe("files_storage_key_tenant_chk");
  });

  it("refuses to rewrite a chunk, and refuses a vector whose width contradicts its dimensions", async () => {
    const rewrite = await rejection(() => sql`
      UPDATE file_chunks SET content = 'tampered' WHERE file_id = ${aliceFile.id} AND chunk_index = 0`);
    expect(rewrite?.code).toBe("23514");
    expect(rewrite?.message).toContain("write-once");

    const narrow = await rejection(() => sql`
      INSERT INTO file_chunk_embeddings (org_id, file_id, processing_version, chunk_index,
                                         model_key, provider, model, dimensions, embedding)
      VALUES (${alice.orgId}, ${aliceFile.id}, 1, 0, 'deterministic:acalys-hash-v1:256',
              'deterministic', 'acalys-hash-v1', 256, '\\x0102'::bytea)`);
    expect(narrow?.code).toBe("23514");
    expect(narrow?.constraint).toBe("file_chunk_embeddings_width_chk");
  });

  it("refuses to mutate a verified checksum, or to restore a deleted file", async () => {
    const tamper = await rejection(() => sql`
      UPDATE files SET checksum_sha256 = repeat('0', 64) WHERE id = ${aliceFile.id}`);
    expect(tamper?.code).toBe("23514");
    expect(tamper?.message).toContain("Verified file checksum is immutable");

    const doomed = await uploadFile(app, alice.cookie, "doomed.txt", "about to be deleted");
    await inject({ method: "DELETE", url: `/dashboard/v1/files/${doomed.id}`, headers: { cookie: alice.cookie } });
    const undelete = await rejection(() => sql`UPDATE files SET deleted_at = NULL WHERE id = ${doomed.id}`);
    expect(undelete?.code).toBe("23514");
    expect(undelete?.message).toContain("cannot be restored");
  });

  it("keeps a viewer read-only and grants a viewer no write scope", async () => {
    const { permissionsForRole } = await import("../../src/common/security/permissions.js");
    expect(permissionsForRole("viewer")).toContain("file:read");
    expect(permissionsForRole("viewer")).not.toContain("file:write");
    // There is no knowledge_base scope: a Knowledge Base is a set of Files inside a Query
    // Tool, so reading one is file:read and editing one is tool:write.
    expect(permissionsForRole("viewer")).not.toContain("knowledge_base:read");
    expect(permissionsForRole("viewer")).toContain("tool:read");
    expect(permissionsForRole("viewer")).not.toContain("tool:write");
    // The billing role has no business touching documents at all.
    expect(permissionsForRole("billing")).not.toContain("file:read");
  });

  it("allowlists the list filters instead of interpolating them", async () => {
    const injected = await inject({
      method: "GET",
      url: `/dashboard/v1/files?status=${encodeURIComponent("ready'; DROP TABLE files; --")}`,
      headers: { cookie: alice.cookie },
    });
    expect(injected.statusCode).toBe(422);

    // A search term full of LIKE metacharacters is data, not syntax.
    const escaped = await inject({
      method: "GET", url: `/dashboard/v1/files?search=${encodeURIComponent("%_\\'")}`,
      headers: { cookie: alice.cookie },
    });
    expect(escaped.statusCode).toBe(200);
    expect(json<any>(escaped).items).toEqual([]);
    expect(await sql`SELECT to_regclass('public.files') AS present`).toEqual([{ present: "files" }]);
  });
});
