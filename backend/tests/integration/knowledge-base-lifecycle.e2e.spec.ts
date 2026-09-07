import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";
import { createKnowledgeBase, json, signup, uploadFile } from "../helpers/files-kb-fixtures.js";

/**
 * Knowledge Base CRUD, membership, indexing and retrieval, end to end.
 *
 * Retrieval runs against the deterministic embedder, which is a real implementation rather
 * than a mock: the vectors, the cosine scoring and the ranking are the ones production uses
 * with a model provider swapped in, so these tests exercise the retrieval path itself and
 * not a stand-in for it.
 */
describe.sequential("knowledge base lifecycle", () => {
  let app: NestFastifyApplication;
  let consumer: FileIngestionConsumer;
  let cookie: string;
  let sql: ReturnType<typeof postgres>;
  let refunds: any;
  let shipping: any;

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const drain = async (rounds = 6) => {
    for (let i = 0; i < rounds; i += 1) await consumer.runOnce("test-worker");
  };
  const getKb = async (id: string) =>
    json<any>(await inject({ method: "GET", url: `/dashboard/v1/knowledge-bases/${id}`, headers: { cookie } }));

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    consumer = app.get(FileIngestionConsumer);
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    const owner = await signup(app, "kb-owner@example.com", "KB Org");
    cookie = owner.cookie;

    refunds = await uploadFile(app, cookie, "refunds.md",
      "Refund policy. Customers may request a refund within thirty days of purchase. "
      + "Refunds are returned to the original payment method and take five business days.");
    shipping = await uploadFile(app, cookie, "shipping.md",
      "Shipping information. Standard delivery arrives in three to five business days. "
      + "Express delivery is next day when ordered before noon.");
    await drain();
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("creates a knowledge base with a frozen retrieval identity that cannot be chosen", async () => {
    const created = await createKnowledgeBase(app, cookie,
      { name: "Support", description: "Customer support documents", embeddingModel: "attacker-choice" });
    // The retrieval identity is not an input; a body naming one is rejected outright.
    expect(created.statusCode).toBe(422);

    const ok = json<any>(await createKnowledgeBase(app, cookie, { name: "Support", description: "Customer support documents" }));
    expect(ok.id).toMatch(/^kb_/);
    expect(ok.indexStatus).toBe("empty");
    expect(ok.embedding).toEqual({ provider: "deterministic", model: "acalys-hash-v1", dimensions: 256 });
  });

  it("refuses a duplicate name and refuses a file that has not finished processing", async () => {
    const duplicate = await createKnowledgeBase(app, cookie, { name: "Support" });
    expect(duplicate.statusCode).toBe(409);
    expect(json<any>(duplicate).error.code).toBe("KNOWLEDGE_BASE_NAME_TAKEN");

    const pending = await uploadFile(app, cookie, "pending.md", "not ingested yet in this test");
    const rejected = await createKnowledgeBase(app, cookie, { name: "Pending KB", fileIds: [pending.id] });
    expect(rejected.statusCode).toBe(409);
    expect(json<any>(rejected).error.code).toBe("FILE_NOT_READY");
    await drain();
  });

  it("replaces membership as an exact set, transactionally", async () => {
    const kb = json<any>(await createKnowledgeBase(app, cookie, { name: "Membership", fileIds: [refunds.id] }));
    expect((await getKb(kb.id)).files.map((f: any) => f.id)).toEqual([refunds.id]);

    const replaced = json<any>(await inject({
      method: "PUT", url: `/dashboard/v1/knowledge-bases/${kb.id}/files`,
      headers: { cookie, "if-match": `"${kb.revision}"` },
      payload: { fileIds: [shipping.id, refunds.id] },
    }));
    // The body is the complete set afterwards, in the order given -- not a merge.
    expect(replaced.files.map((f: any) => f.id)).toEqual([shipping.id, refunds.id]);
    expect(replaced.fileCount).toBe(2);

    const emptied = json<any>(await inject({
      method: "PUT", url: `/dashboard/v1/knowledge-bases/${kb.id}/files`,
      headers: { cookie, "if-match": `"${replaced.revision}"` },
      payload: { fileIds: [] },
    }));
    expect(emptied.files).toEqual([]);
    expect(emptied.indexStatus).toBe("empty");
  });

  it("applies none of a membership replacement that names one unusable file", async () => {
    const kb = json<any>(await createKnowledgeBase(app, cookie, { name: "Atomic", fileIds: [refunds.id] }));
    const rejected = await inject({
      method: "PUT", url: `/dashboard/v1/knowledge-bases/${kb.id}/files`,
      headers: { cookie, "if-match": `"${kb.revision}"` },
      payload: { fileIds: [shipping.id, "file_01hzzzzzzzzzzzzzzzzzzzzzzz"] },
    });
    expect(rejected.statusCode).toBe(422);

    // The original membership survives untouched: no partial application.
    const after = await getKb(kb.id);
    expect(after.files.map((f: any) => f.id)).toEqual([refunds.id]);
    expect(after.revision).toBe(kb.revision);
  });

  it("requires a current revision to change membership", async () => {
    const kb = json<any>(await createKnowledgeBase(app, cookie, { name: "Concurrency", fileIds: [refunds.id] }));
    const missing = await inject({
      method: "PUT", url: `/dashboard/v1/knowledge-bases/${kb.id}/files`,
      headers: { cookie }, payload: { fileIds: [] },
    });
    expect(missing.statusCode).toBe(428);

    const stale = await inject({
      method: "PUT", url: `/dashboard/v1/knowledge-bases/${kb.id}/files`,
      headers: { cookie, "if-match": '"999"' }, payload: { fileIds: [] },
    });
    expect(stale.statusCode).toBe(412);
  });

  it("indexes membership and answers a query with the right source", async () => {
    const kb = json<any>(await createKnowledgeBase(app, cookie,
      { name: "Retrieval", fileIds: [refunds.id, shipping.id] }));
    await inject({ method: "POST", url: `/dashboard/v1/knowledge-bases/${kb.id}/index`, headers: { cookie } });
    await drain();

    const indexed = await getKb(kb.id);
    expect(indexed.indexStatus).toBe("ready");
    expect(indexed.indexedChunkCount).toBeGreaterThan(0);
    expect(indexed.lastIndexedAt).not.toBeNull();

    const result = json<any>(await inject({
      method: "POST", url: `/dashboard/v1/knowledge-bases/${kb.id}/query`,
      headers: { cookie }, payload: { query: "refund within thirty days", topK: 3 },
    }));
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results[0].fileId).toBe(refunds.id);
    expect(result.results[0].fileName).toBe("refunds.md");
    expect(result.results[0].content).toContain("refund");
    // Scores are descending, and no raw vector ever leaves the API.
    const scores = result.results.map((hit: any) => hit.score);
    expect([...scores].sort((a: number, b: number) => b - a)).toEqual(scores);
    expect(JSON.stringify(result)).not.toContain("embedding");
  });

  it("shares embeddings between knowledge bases over the same file", async () => {
    const before = await sql`SELECT count(*)::int AS n FROM file_chunk_embeddings WHERE file_id = ${refunds.id}`;
    const second = json<any>(await createKnowledgeBase(app, cookie, { name: "Second Over Refunds", fileIds: [refunds.id] }));
    await inject({ method: "POST", url: `/dashboard/v1/knowledge-bases/${second.id}/index`, headers: { cookie } });
    await drain();

    // Embeddings are keyed by (file, version, ordinal, model) rather than by Knowledge
    // Base, so the second one costs no additional vectors.
    const after = await sql`SELECT count(*)::int AS n FROM file_chunk_embeddings WHERE file_id = ${refunds.id}`;
    expect(after[0]!.n).toBe(before[0]!.n);
    expect((await getKb(second.id)).indexStatus).toBe("ready");
  });

  it("returns an empty result for an unindexed knowledge base rather than an error", async () => {
    const kb = json<any>(await createKnowledgeBase(app, cookie, { name: "Never Indexed" }));
    const result = await inject({
      method: "POST", url: `/dashboard/v1/knowledge-bases/${kb.id}/query`,
      headers: { cookie }, payload: { query: "anything at all" },
    });
    expect(result.statusCode).toBe(200);
    expect(json<any>(result).results).toEqual([]);
  });

  it("marks the index stale when a member file is deleted, and drops the membership", async () => {
    const doomed = await uploadFile(app, cookie, "doomed-member.md", "This document will be deleted while a KB holds it.");
    await drain();
    const kb = json<any>(await createKnowledgeBase(app, cookie, { name: "Losing A Member", fileIds: [doomed.id, refunds.id] }));
    await inject({ method: "POST", url: `/dashboard/v1/knowledge-bases/${kb.id}/index`, headers: { cookie } });
    await drain();
    expect((await getKb(kb.id)).indexStatus).toBe("ready");

    await inject({ method: "DELETE", url: `/dashboard/v1/files/${doomed.id}`, headers: { cookie } });

    const after = await getKb(kb.id);
    // Deleting a file cannot leave an invalid active membership behind.
    expect(after.files.map((f: any) => f.id)).toEqual([refunds.id]);
    expect(after.fileCount).toBe(1);
    expect(after.indexStatus).toBe("stale");
  });

  it("deletes a knowledge base without destroying the files it contained", async () => {
    const kb = json<any>(await createKnowledgeBase(app, cookie, { name: "Disposable", fileIds: [refunds.id] }));
    const deleted = await inject({ method: "DELETE", url: `/dashboard/v1/knowledge-bases/${kb.id}`, headers: { cookie } });
    expect(deleted.statusCode).toBe(204);
    expect((await inject({ method: "GET", url: `/dashboard/v1/knowledge-bases/${kb.id}`, headers: { cookie } })).statusCode).toBe(404);

    // The member file survives: a Knowledge Base groups documents, it does not own them.
    const file = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${refunds.id}`, headers: { cookie } }));
    expect(file.status).toBe("ready");
  });

  it("refuses to delete a knowledge base a query tool still references", async () => {
    const kb = json<any>(await createKnowledgeBase(app, cookie, { name: "Referenced By Tool", fileIds: [refunds.id] }));
    const [tool] = await sql`
      INSERT INTO tools (id, org_id, name, api_type, configuration)
      VALUES (${`tool_q${Date.now()}`}, (SELECT org_id FROM knowledge_bases WHERE id = ${kb.id}),
              'Support Query', 'query', '{}'::jsonb)
      RETURNING id, org_id`;
    await sql`
      INSERT INTO query_tool_knowledge_bases (org_id, tool_id, knowledge_base_id)
      VALUES (${tool!.org_id}, ${tool!.id}, ${kb.id})`;

    const refused = await inject({ method: "DELETE", url: `/dashboard/v1/knowledge-bases/${kb.id}`, headers: { cookie } });
    expect(refused.statusCode).toBe(409);
    const body = json<any>(refused);
    expect(body.error.code).toBe("KNOWLEDGE_BASE_IN_USE");
    // The response names the Tool, so the operator knows where to detach it.
    expect(body.error.details.toolId).toBe(tool!.id);

    // Detaching it there makes the delete succeed.
    await sql`DELETE FROM query_tool_knowledge_bases WHERE tool_id = ${tool!.id}`;
    expect((await inject({ method: "DELETE", url: `/dashboard/v1/knowledge-bases/${kb.id}`, headers: { cookie } })).statusCode).toBe(204);
  });

  it("replays an identical creation instead of creating a second knowledge base", async () => {
    const key = "kb-fixed-key";
    const first = json<any>(await createKnowledgeBase(app, cookie, { name: "Idempotent KB" }, key));
    const second = json<any>(await createKnowledgeBase(app, cookie, { name: "Idempotent KB" }, key));
    expect(second.id).toBe(first.id);

    const conflicting = await createKnowledgeBase(app, cookie, { name: "Different Name" }, key);
    expect(conflicting.statusCode).toBe(409);
    expect(json<any>(conflicting).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });
});
