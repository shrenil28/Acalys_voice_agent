import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";
import { createKnowledgeBase, initiateUpload, json, signup, uploadFile } from "../helpers/files-kb-fixtures.js";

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
  let aliceKb: any;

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
    aliceKb = json<any>(await createKnowledgeBase(app, alice.cookie,
      { name: "Alice KB", fileIds: [aliceFile.id] }));
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("gives a foreign resource and a nonexistent one the same answer", async () => {
    const foreignFile = await inject({ method: "GET", url: `/dashboard/v1/files/${aliceFile.id}`, headers: { cookie: mallory.cookie } });
    const missingFile = await inject({ method: "GET", url: "/dashboard/v1/files/file_01hzzzzzzzzzzzzzzzzzzzzzzz", headers: { cookie: mallory.cookie } });
    const foreignKb = await inject({ method: "GET", url: `/dashboard/v1/knowledge-bases/${aliceKb.id}`, headers: { cookie: mallory.cookie } });
    const missingKb = await inject({ method: "GET", url: "/dashboard/v1/knowledge-bases/kb_01hzzzzzzzzzzzzzzzzzzzzzzz", headers: { cookie: mallory.cookie } });

    // Identical status AND identical body. A different error code, message or shape would
    // let an attacker distinguish "exists but is not yours" from "does not exist".
    expect(foreignFile.statusCode).toBe(404);
    expect(missingFile.statusCode).toBe(404);
    expect(json<any>(foreignFile).error.code).toBe(json<any>(missingFile).error.code);
    expect(foreignKb.statusCode).toBe(404);
    expect(missingKb.statusCode).toBe(404);
    expect(json<any>(foreignKb).error.code).toBe(json<any>(missingKb).error.code);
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

  it("will not admit another organization's file into a knowledge base", async () => {
    const created = await createKnowledgeBase(app, mallory.cookie,
      { name: "Mallory KB", fileIds: [aliceFile.id] });
    expect(created.statusCode).toBe(422);
    // The message must not confirm the id exists somewhere else.
    expect(JSON.stringify(json<any>(created))).toContain("Unknown file");
  });

  it("rejects a cross-organization knowledge base membership at the database level", async () => {
    const mallorysKb = json<any>(await createKnowledgeBase(app, mallory.cookie, { name: "Mallory Own KB" }));
    const result = await rejection(() => sql`
      INSERT INTO knowledge_base_files (org_id, knowledge_base_id, file_id)
      VALUES (${mallory.orgId}, ${mallorysKb.id}, ${aliceFile.id})`);

    // 23503: foreign key violation. The composite (org_id, file_id) reference makes the row
    // impossible, so this holds even for a caller that never touches the service layer.
    expect(result?.code).toBe("23503");
    expect(result?.constraint).toBe("knowledge_base_files_org_file_fkey");
  });

  it("rejects a cross-organization query tool reference at the database level", async () => {
    const [tool] = await sql`
      INSERT INTO tools (id, org_id, name, api_type, configuration)
      VALUES (${`tool_mal${Date.now()}`}, ${mallory.orgId}, 'Mallory Query', 'query', '{}'::jsonb)
      RETURNING id`;
    const result = await rejection(() => sql`
      INSERT INTO query_tool_knowledge_bases (org_id, tool_id, knowledge_base_id)
      VALUES (${mallory.orgId}, ${tool!.id}, ${aliceKb.id})`);

    expect(result?.code).toBe("23503");
    expect(result?.constraint).toBe("query_tool_knowledge_bases_org_kb_fkey");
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
    expect(permissionsForRole("viewer")).toContain("knowledge_base:read");
    expect(permissionsForRole("viewer")).not.toContain("knowledge_base:write");
    // The billing role has no business touching documents at all.
    expect(permissionsForRole("billing")).not.toContain("file:read");
    expect(permissionsForRole("billing")).not.toContain("knowledge_base:read");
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
