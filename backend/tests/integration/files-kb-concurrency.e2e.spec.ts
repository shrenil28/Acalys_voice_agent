import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";
import { FileIngestionService } from "../../src/modules/files/ingestion/file-ingestion.service.js";
import { createKnowledgeBase, initiateUpload, json, putContent, signup, uploadFile } from "../helpers/files-kb-fixtures.js";

/**
 * Real races, issued concurrently against real PostgreSQL.
 *
 * Every case here asserts a SERIALIZED outcome: exactly one winner, and a loser that fails
 * cleanly rather than producing a half-applied state. "Both succeeded" and "one crashed
 * with an internal error" are equally failures -- the second means a constraint fired
 * somewhere that never got translated into an answer a client can act on.
 */
describe.sequential("files + knowledge base concurrency", () => {
  let app: NestFastifyApplication;
  let consumer: FileIngestionConsumer;
  let ingestion: FileIngestionService;
  let cookie: string;
  let orgId: string;
  let sql: ReturnType<typeof postgres>;

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const drain = async (rounds = 6) => {
    for (let i = 0; i < rounds; i += 1) await consumer.runOnce("test-worker");
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    consumer = app.get(FileIngestionConsumer);
    ingestion = app.get(FileIngestionService);
    sql = postgres(process.env.DATABASE_URL!, { max: 6, prepare: false });
    const owner = await signup(app, "race@example.com", "Race Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("admits exactly one of two concurrent uploads of different content", async () => {
    const promised = Buffer.from("the content this reservation was created for", "utf8");
    const initiated = json<any>(await initiateUpload(app, cookie, { filename: "race.txt", body: promised, withChecksum: false }));
    const other = Buffer.from("entirely different content of a different size!!", "utf8");

    const [first, second] = await Promise.all([
      putContent(app, cookie, initiated.id, promised),
      putContent(app, cookie, initiated.id, other),
    ]);

    const statuses = [first.statusCode, second.statusCode].sort();
    // The size check rejects the substitute (422) or, if it lost the row lock, the
    // already-uploaded conflict does (409). Either way exactly one write wins.
    expect(statuses[0]).toBe(200);
    expect([409, 422]).toContain(statuses[1]);

    const [row] = await sql`SELECT status, size_bytes, checksum_sha256 FROM files WHERE id = ${initiated.id}`;
    expect(row!.status).toBe("uploaded");
    expect(Number(row!.size_bytes)).toBe(promised.byteLength);
  });

  it("treats two concurrent identical uploads as one request", async () => {
    const body = Buffer.from("identical bytes sent twice at once", "utf8");
    const initiated = json<any>(await initiateUpload(app, cookie, { filename: "twice.txt", body }));

    const responses = await Promise.all([
      putContent(app, cookie, initiated.id, body),
      putContent(app, cookie, initiated.id, body),
    ]);
    // A client retrying over a slow network must not be told its own upload conflicts.
    expect(responses.map((r) => r.statusCode)).toEqual([200, 200]);
    const [row] = await sql`SELECT revision FROM files WHERE id = ${initiated.id}`;
    // One state change, not two: the replay did not advance the revision again.
    expect(row!.revision).toBe(2);
  });

  it("lets only one worker claim any given ingestion job", async () => {
    // Drain first. Earlier tests leave their own jobs queued, and with more than one
    // eligible job two workers legitimately claim two DIFFERENT jobs -- which would make
    // this pass while proving nothing about exclusion on a single job.
    await drain(10);
    const idle = await sql`SELECT count(*)::int AS n FROM durable_jobs
                            WHERE kind = 'file.ingestion' AND state IN ('pending', 'retry_wait')`;
    expect(idle[0]!.n).toBe(0);

    await uploadFile(app, cookie, "contested.md", "A document two workers will try to claim at once.");

    const claims = await Promise.all([
      consumer["jobs"].claimNext("file.ingestion", "worker-a", { leaseMs: 30_000 }),
      consumer["jobs"].claimNext("file.ingestion", "worker-b", { leaseMs: 30_000 }),
    ]);
    // FOR UPDATE SKIP LOCKED: the loser sees no eligible job rather than the same one.
    const won = claims.filter((claim) => claim !== null);
    expect(won).toHaveLength(1);

    // And the lease is genuinely exclusive: a third worker cannot take the leased job.
    expect(await consumer["jobs"].claimNext("file.ingestion", "worker-c", { leaseMs: 30_000 })).toBeNull();
    await consumer["jobs"].reportSuccess(won[0]!.orgId, won[0]!.jobId, won[0]!.leaseToken, {});
  });

  it("never lets two concurrent ingestions of one file duplicate its chunks", async () => {
    const file = await uploadFile(app, cookie, "parallel.md",
      Array.from({ length: 15 }, (_, i) => `Paragraph ${i} of a document being ingested twice.`).join("\n\n"));

    // Both calls go straight at the service, bypassing the queue's own exclusion, so the
    // only thing standing between them is the row lock and the chunk primary key.
    const outcomes = await Promise.all([
      ingestion.ingest(orgId, file.id),
      ingestion.ingest(orgId, file.id),
    ]);
    expect(outcomes.some((outcome) => outcome.kind === "ingested")).toBe(true);

    const chunks = await sql`
      SELECT chunk_index, count(*)::int AS n FROM file_chunks
       WHERE file_id = ${file.id} GROUP BY chunk_index HAVING count(*) > 1`;
    expect(chunks).toEqual([]);

    const [row] = await sql`SELECT status, chunk_count FROM files WHERE id = ${file.id}`;
    expect(row!.status).toBe("ready");
    const [actual] = await sql`SELECT count(*)::int AS n FROM file_chunks WHERE file_id = ${file.id}`;
    // The recorded count is the truth about the stored rows, not an optimistic guess.
    expect(actual!.n).toBe(row!.chunk_count);
  });

  it("does not resurrect content when ingestion and deletion race", async () => {
    const file = await uploadFile(app, cookie, "vanishing.md", "This file is deleted while it is being ingested.");

    const [, deletion] = await Promise.all([
      ingestion.ingest(orgId, file.id),
      inject({ method: "DELETE", url: `/dashboard/v1/files/${file.id}`, headers: { cookie } }),
    ]);
    expect([204, 404]).toContain(deletion.statusCode);
    await drain();

    const [row] = await sql`SELECT status FROM files WHERE id = ${file.id}`;
    if (row!.status === "deleting" || row!.status === "deleted") {
      // Deletion won: no chunk may survive it, whichever order the two transactions
      // committed in. A chunk left behind would be deleted content still being indexed.
      expect(await sql`SELECT 1 FROM file_chunks WHERE file_id = ${file.id}`).toHaveLength(0);
    } else {
      expect(row!.status).toBe("ready");
    }
  });

  it("serializes concurrent membership replacements behind the revision", async () => {
    const [a, b] = await Promise.all([
      uploadFile(app, cookie, "member-a.md", "First candidate member document."),
      uploadFile(app, cookie, "member-b.md", "Second candidate member document."),
    ]);
    await drain();
    const kb = json<any>(await createKnowledgeBase(app, cookie, { name: "Contested Membership" }));

    const replace = (fileIds: string[]) => inject({
      method: "PUT", url: `/dashboard/v1/knowledge-bases/${kb.id}/files`,
      headers: { cookie, "if-match": `"${kb.revision}"` }, payload: { fileIds },
    });
    const [first, second] = await Promise.all([replace([a.id]), replace([b.id])]);

    // One writer wins on the revision; the other is told it was stale rather than
    // overwriting a set it never saw.
    const statuses = [first.statusCode, second.statusCode].sort();
    expect(statuses).toEqual([200, 412]);

    const rows = await sql`SELECT file_id FROM knowledge_base_files WHERE knowledge_base_id = ${kb.id}`;
    // Exactly one membership, never a blend of both requests.
    expect(rows).toHaveLength(1);
    expect([a.id, b.id]).toContain(rows[0]!.file_id);
  });

  it("keeps a knowledge base delete and a query tool reference from crossing", async () => {
    const file = await uploadFile(app, cookie, "tool-backed.md", "Content behind a query tool.");
    await drain();
    const kb = json<any>(await createKnowledgeBase(app, cookie, { name: "Tool Race", fileIds: [file.id] }));
    const [tool] = await sql`
      INSERT INTO tools (id, org_id, name, api_type, configuration)
      VALUES (${`tool_race${Date.now()}`}, ${orgId}, 'Race Query', 'query', '{}'::jsonb) RETURNING id`;

    const [deletion, reference] = await Promise.allSettled([
      inject({ method: "DELETE", url: `/dashboard/v1/knowledge-bases/${kb.id}`, headers: { cookie } }),
      sql`INSERT INTO query_tool_knowledge_bases (org_id, tool_id, knowledge_base_id)
          VALUES (${orgId}, ${tool!.id}, ${kb.id})`,
    ]);

    const references = await sql`SELECT 1 FROM query_tool_knowledge_bases WHERE knowledge_base_id = ${kb.id}`;
    const [row] = await sql`SELECT status FROM knowledge_bases WHERE id = ${kb.id}`;
    // A deleted Knowledge Base with a live Tool reference is the one outcome that must be
    // unreachable: ON DELETE RESTRICT and the service-level check together forbid it.
    expect(row!.status === "deleted" && references.length > 0).toBe(false);
    expect(deletion.status).toBe("fulfilled");
    expect(["fulfilled", "rejected"]).toContain(reference.status);
  });

  it("does not let a retry and an in-flight ingestion both own the same file", async () => {
    const scan = Buffer.from("%PDF-1.4\nnot a parseable document body", "latin1");
    const file = await uploadFile(app, cookie, "will-fail.pdf", scan);
    await drain();
    const [failed] = await sql`SELECT status, processing_version FROM files WHERE id = ${file.id}`;
    expect(failed!.status).toBe("failed");

    const retries = await Promise.all([
      inject({ method: "POST", url: `/dashboard/v1/files/${file.id}/ingestion/retry`, headers: { cookie } }),
      inject({ method: "POST", url: `/dashboard/v1/files/${file.id}/ingestion/retry`, headers: { cookie } }),
    ]);
    const statuses = retries.map((r) => r.statusCode).sort();
    // The second retry finds the file already `processing`, which is not retryable.
    expect(statuses[0]).toBe(201);
    expect(statuses[1]).toBe(409);

    const [row] = await sql`SELECT processing_version FROM files WHERE id = ${file.id}`;
    // One version advance, not two: a double bump would orphan a version's chunks.
    expect(row!.processing_version).toBe(failed!.processing_version + 1);
  });

  it("creates only one knowledge base when the same name is requested twice at once", async () => {
    const [first, second] = await Promise.all([
      createKnowledgeBase(app, cookie, { name: "Simultaneous" }),
      createKnowledgeBase(app, cookie, { name: "Simultaneous" }),
    ]);
    const statuses = [first.statusCode, second.statusCode].sort();
    expect(statuses[0]).toBe(201);
    // The unique index turns the loser into a clean 409, not an internal error.
    expect(statuses[1]).toBe(409);

    const rows = await sql`
      SELECT 1 FROM knowledge_bases WHERE org_id = ${orgId} AND lower(name) = 'simultaneous' AND deleted_at IS NULL`;
    expect(rows).toHaveLength(1);
  });
});
