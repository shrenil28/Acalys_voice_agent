import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";
import { createKnowledgeBase, json, signup, uploadFile } from "../helpers/files-kb-fixtures.js";

/**
 * The chain the product actually has:
 *
 *     File --> Knowledge Base --> Query Tool --> Assistant
 *
 * An Assistant never references a Knowledge Base. It references a Query Tool, through the
 * Assistant->Tool binding that already exists and is already versioned and snapshotted, and
 * the Query Tool references the Knowledge Base. These tests pin that shape, because the
 * tempting alternative -- an Assistant->KnowledgeBase table -- would be a second binding
 * model for the same idea with none of the reproducibility machinery.
 */
describe.sequential("query tool knowledge bases", () => {
  let app: NestFastifyApplication;
  let consumer: FileIngestionConsumer;
  let sql: ReturnType<typeof postgres>;
  let cookie: string;
  let orgId: string;
  let kbA: any;
  let kbB: any;
  let queryToolId: string;

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const drain = async (rounds = 5) => {
    for (let i = 0; i < rounds; i += 1) await consumer.runOnce("test-worker");
  };
  const createTool = async (apiType: string, name: string) => {
    const response = await inject({
      method: "POST", url: "/dashboard/v1/tools",
      headers: { cookie, "idempotency-key": `tool_${Math.random().toString(36).slice(2)}` },
      payload: { name, apiType },
    });
    expect(response.statusCode).toBe(201);
    return json<any>(response).id as string;
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    consumer = app.get(FileIngestionConsumer);
    sql = postgres(process.env.DATABASE_URL!, { max: 3, prepare: false });
    const owner = await signup(app, "chain@example.com", "Chain Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;

    const file = await uploadFile(app, cookie, "policy.md", "Refunds are issued within thirty days.");
    await drain();
    kbA = json<any>(await createKnowledgeBase(app, cookie, { name: "Policies", fileIds: [file.id] }));
    kbB = json<any>(await createKnowledgeBase(app, cookie, { name: "Shipping" }));
    queryToolId = await createTool("query", "Support Lookup");
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("has no assistant-to-knowledge-base binding surface at all", async () => {
    // The route does not exist, and neither does a table for it. Both are asserted,
    // because the point is that this shape was deliberately not built.
    const assistant = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Support" },
    }));
    const attempted = await inject({
      method: "PUT", url: `/dashboard/v1/assistants/${assistant.id}/knowledge-bases`,
      headers: { cookie }, payload: { knowledgeBaseIds: [kbA.id] },
    });
    expect(attempted.statusCode).toBe(404);

    const tables = await sql`SELECT to_regclass('public.assistant_knowledge_bases') AS present`;
    expect(tables[0]!.present).toBeNull();
  });

  it("references knowledge bases from a query tool as an exact set", async () => {
    const empty = json<any>(await inject({
      method: "GET", url: `/dashboard/v1/tools/${queryToolId}/knowledge-bases`, headers: { cookie },
    }));
    expect(empty.items).toEqual([]);

    const set = json<any>(await inject({
      method: "PUT", url: `/dashboard/v1/tools/${queryToolId}/knowledge-bases`,
      headers: { cookie }, payload: { knowledgeBaseIds: [kbB.id, kbA.id] },
    }));
    // Order is preserved, and each entry carries the index state the dashboard needs.
    expect(set.items.map((item: any) => item.id)).toEqual([kbB.id, kbA.id]);
    expect(set.items[1].name).toBe("Policies");
    expect(set.items[1].fileCount).toBe(1);

    const replaced = json<any>(await inject({
      method: "PUT", url: `/dashboard/v1/tools/${queryToolId}/knowledge-bases`,
      headers: { cookie }, payload: { knowledgeBaseIds: [kbA.id] },
    }));
    // Replacement, not a merge: kbB is gone because the body did not name it.
    expect(replaced.items.map((item: any) => item.id)).toEqual([kbA.id]);
  });

  it("refuses to reference a knowledge base from a tool that is not a query tool", async () => {
    const httpToolId = await createTool("apiRequest", "Fetch Order");
    const refused = await inject({
      method: "PUT", url: `/dashboard/v1/tools/${httpToolId}/knowledge-bases`,
      headers: { cookie }, payload: { knowledgeBaseIds: [kbA.id] },
    });
    expect(refused.statusCode).toBe(409);
    expect(json<any>(refused).error.code).toBe("TOOL_NOT_QUERY_TYPE");
  });

  it("refuses an unknown or foreign knowledge base identically", async () => {
    const other = await signup(app, "outsider@example.com", "Outsider Org");
    const foreignKb = json<any>(await createKnowledgeBase(app, other.cookie, { name: "Outsider KB" }));

    const foreign = await inject({
      method: "PUT", url: `/dashboard/v1/tools/${queryToolId}/knowledge-bases`,
      headers: { cookie }, payload: { knowledgeBaseIds: [foreignKb.id] },
    });
    const missing = await inject({
      method: "PUT", url: `/dashboard/v1/tools/${queryToolId}/knowledge-bases`,
      headers: { cookie }, payload: { knowledgeBaseIds: ["kb_01hzzzzzzzzzzzzzzzzzzzzzzz"] },
    });
    expect(foreign.statusCode).toBe(422);
    expect(missing.statusCode).toBe(422);
    // Same code and same shape: the response cannot be used to prove the foreign id exists.
    expect(json<any>(foreign).error.code).toBe(json<any>(missing).error.code);

    // The existing reference is untouched by either rejected request.
    const current = json<any>(await inject({
      method: "GET", url: `/dashboard/v1/tools/${queryToolId}/knowledge-bases`, headers: { cookie },
    }));
    expect(current.items.map((item: any) => item.id)).toEqual([kbA.id]);
  });

  it("blocks deleting a knowledge base a query tool still consumes, and names the tool", async () => {
    const refused = await inject({
      method: "DELETE", url: `/dashboard/v1/knowledge-bases/${kbA.id}`, headers: { cookie },
    });
    expect(refused.statusCode).toBe(409);
    expect(json<any>(refused).error.details.toolId).toBe(queryToolId);

    // Detaching it in the Query Tool is what unblocks the delete -- the operator is told
    // where to go, and going there works.
    await inject({
      method: "PUT", url: `/dashboard/v1/tools/${queryToolId}/knowledge-bases`,
      headers: { cookie }, payload: { knowledgeBaseIds: [] },
    });
    expect((await inject({
      method: "DELETE", url: `/dashboard/v1/knowledge-bases/${kbA.id}`, headers: { cookie },
    })).statusCode).toBe(204);
  });

  it("connects an assistant to a knowledge base only through a tool binding", async () => {
    const kb = json<any>(await createKnowledgeBase(app, cookie, { name: "Bound Through Tool" }));
    await inject({
      method: "PUT", url: `/dashboard/v1/tools/${queryToolId}/knowledge-bases`,
      headers: { cookie }, payload: { knowledgeBaseIds: [kb.id] },
    });

    const assistant = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Chain Assistant" },
    }));
    /**
     * The Query Tool must be PUBLISHED before an Assistant can bind it.
     *
     * That refusal is the reproducibility machinery this architecture exists to reuse: an
     * Assistant binds a Tool version, and the version is an immutable snapshot. It is also
     * the seam the deferred runtime slice consumes -- see the ledger's handoff note on what
     * the snapshot must additionally freeze for retrieval to be replayable.
     */
    const published = await inject({
      method: "POST", url: `/dashboard/v1/tools/${queryToolId}/publish`, headers: { cookie }, payload: {},
    });
    expect(published.statusCode).toBe(200);

    const current = await inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/tool-bindings`, headers: { cookie },
    });
    const bound = await inject({
      method: "PUT", url: `/dashboard/v1/assistants/${assistant.id}/tool-bindings`,
      headers: { cookie, "if-match": current.headers.etag as string },
      // `versionMode: "latest"` is the existing binding's own vocabulary. Pinning a Tool
      // version here is what a later runtime slice uses to freeze the retrieval identity
      // for Call reproducibility -- machinery an Assistant->KnowledgeBase table would not
      // have had.
      payload: { bindings: [{ toolId: queryToolId, versionMode: "latest" }] },
    });
    expect([200, 204]).toContain(bound.statusCode);

    /**
     * The reachable path, asserted over BOTH binding tables.
     *
     * A dashboard session's edit lands in that user's private Assistant draft first and is
     * promoted to `assistant_tool_bindings` on publish -- the existing Assistant model,
     * which this architecture reuses rather than replaces. Either row proves the same
     * thing: the Assistant reaches the Knowledge Base only by way of the Query Tool.
     */
    const chain = await sql`
      SELECT b.assistant_id, qtkb.knowledge_base_id
        FROM (
          SELECT org_id, assistant_id, tool_id FROM assistant_tool_bindings
          UNION ALL
          SELECT org_id, assistant_id, tool_id FROM assistant_draft_tool_bindings
        ) b
        JOIN query_tool_knowledge_bases qtkb
          ON qtkb.org_id = b.org_id AND qtkb.tool_id = b.tool_id
       WHERE b.org_id = ${orgId} AND b.assistant_id = ${assistant.id}`;
    expect(chain).toEqual([{ assistant_id: assistant.id, knowledge_base_id: kb.id }]);

    // And there is no direct edge: nothing in the schema joins an Assistant to a Knowledge
    // Base without passing through a Tool.
    const directEdges = await sql`
      SELECT c.table_name FROM information_schema.columns c
       WHERE c.column_name = 'knowledge_base_id' AND c.table_schema = 'public'
         AND c.table_name LIKE 'assistant%'`;
    expect(directEdges).toEqual([]);
  });
});
