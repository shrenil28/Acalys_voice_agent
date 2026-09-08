import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";

/**
 * Text as a Knowledge Base source, end to end against real PostgreSQL.
 *
 * Ingestion is driven by the REAL consumer, so the lease, attempt budget, state transitions,
 * chunk writes and embeddings are the ones that run in production. What this suite is really
 * checking is that a text source converges with an upload after the document is produced --
 * because that convergence is the entire argument for putting text in `files` rather than
 * building a parallel model beside it.
 */
describe.sequential("text knowledge sources", () => {
  let app: NestFastifyApplication;
  let consumer: FileIngestionConsumer;
  let cookie: string;
  let orgId: string;
  let sql: ReturnType<typeof postgres>;

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const drain = async (rounds = 6): Promise<void> => {
    for (let round = 0; round < rounds; round += 1) await consumer.runOnce("test-worker");
  };

  const createText = (payload: unknown, key = `text-${Math.random().toString(36).slice(2, 10)}`) =>
    inject({
      method: "POST", url: "/dashboard/v1/files/text",
      headers: { cookie, "idempotency-key": key },
      payload,
    });

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    consumer = app.get(FileIngestionConsumer);
    const owner = await signup(app, "text-owner@example.com", "Text Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("creates in one step, with no reservation to complete", async () => {
    // The difference from an upload that matters to a caller: the content arrives with the
    // request, so there is no second call and no window in which the source is half-created.
    const response = await createText({
      name: "Refund policy",
      content: "Customers may request a refund within 30 days of purchase. Refunds are issued to the original payment method.",
    });
    expect(response.statusCode).toBe(201);
    const created = json<any>(response);

    expect(created.status).toBe("uploaded");
    expect(created.source).toBe("text");
    expect(created.sizeBytes).toBeGreaterThan(0);
    expect(created.checksumSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("never claims to be an uploaded file", async () => {
    // The whole point of widening `files.source` rather than synthesizing a .txt upload: a
    // text source must stay distinguishable from a real one afterwards.
    const created = json<any>(await createText({ name: "Notes", content: "Some pasted notes." }));
    const [row] = await sql<{
      storage_key: string | null; storage_provider: string | null; mime_type: string | null;
      declared_mime_type: string | null; original_filename: string | null;
      declared_size_bytes: number | null; upload_expires_at: Date | null;
    }[]>`
      SELECT storage_key, storage_provider, mime_type, declared_mime_type, original_filename,
             declared_size_bytes, upload_expires_at
        FROM files WHERE id = ${created.id}
    `;
    for (const [column, value] of Object.entries(row!)) {
      expect(value, column).toBeNull();
    }
  });

  it("becomes searchable through the same pipeline an upload uses", async () => {
    const created = json<any>(await createText({
      name: "Shipping",
      content: "Standard shipping takes three to five business days. Express shipping arrives the next business day.",
    }));
    await drain();

    const [row] = await sql<{ status: string; chunk_count: number; parser_id: string; text_char_count: number }[]>`
      SELECT status, chunk_count, parser_id, text_char_count FROM files WHERE id = ${created.id}
    `;
    expect(row!.status).toBe("ready");
    expect(row!.chunk_count).toBeGreaterThan(0);
    // Named honestly rather than borrowing a real parser's identity: a retrieval hit should be
    // able to say where its text came from.
    expect(row!.parser_id).toBe("text-source");

    const chunks = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM file_chunks WHERE file_id = ${created.id}
    `;
    expect(chunks[0]!.n).toBe(row!.chunk_count);

    // And it is retrievable, which is the only test that proves the convergence was real.
    const queried = await inject({
      method: "POST", url: "/dashboard/v1/knowledge-base/query", headers: { cookie },
      payload: { fileIds: [created.id], query: "how long does shipping take", topK: 3 },
    });
    expect(queried.statusCode).toBe(200);
    expect(json<any>(queried).results.length).toBeGreaterThan(0);
  });

  it("has no original object to download", async () => {
    // Download returns the file a customer uploaded. There isn't one, and inventing a .txt
    // here would be the synthetic-file shape this design exists to avoid.
    const created = json<any>(await createText({ name: "No download", content: "Nothing to download." }));
    const response = await inject({
      method: "GET", url: `/dashboard/v1/files/${created.id}/content`, headers: { cookie },
    });
    expect(response.statusCode).toBe(409);
    expect(json<any>(response).error?.code).toBe("FILE_NOT_AN_UPLOAD");
  });

  it("answers a replayed request with the original source rather than a second one", async () => {
    const key = `replay-${Math.random().toString(36).slice(2, 10)}`;
    const payload = { name: "Replayed", content: "The same note, sent twice." };
    const first = json<any>(await createText(payload, key));
    const second = json<any>(await createText(payload, key));
    expect(second.id).toBe(first.id);

    const rows = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM files WHERE org_id = ${orgId} AND name = 'Replayed'
    `;
    expect(rows[0]!.n).toBe(1);
  });

  it("refuses a different request reusing an idempotency key", async () => {
    const key = `reuse-${Math.random().toString(36).slice(2, 10)}`;
    await createText({ name: "First", content: "One." }, key);
    const conflicting = await createText({ name: "Second", content: "Two." }, key);
    expect(conflicting.statusCode).toBe(409);
    expect(json<any>(conflicting).error?.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("bounds the text at the same limit the database enforces", async () => {
    const tooLong = await createText({ name: "Huge", content: "x".repeat(1_000_001) });
    expect(tooLong.statusCode).toBe(422);
    // And the boundary itself is accepted, so the limit is the limit rather than approximately.
    const atLimit = await createText({ name: "At the limit", content: "y".repeat(1_000_000) });
    expect(atLimit.statusCode).toBe(201);
  });

  it("refuses empty text rather than creating a source with nothing in it", async () => {
    expect((await createText({ name: "Empty", content: "" })).statusCode).toBe(422);
    // Whitespace is content as far as the schema is concerned, but produces no chunks, so the
    // ingestion path is what refuses it -- with a reason a customer can act on.
    const blank = json<any>(await createText({ name: "Blank", content: "   \n  \n " }));
    await drain();
    const [row] = await sql<{ status: string; error_code: string | null }[]>`
      SELECT status, error_code FROM files WHERE id = ${blank.id}
    `;
    expect(row!.status).toBe("failed");
    expect(row!.error_code).toBe("no_extractable_text");
  });

  it("keeps one organization's text out of another's", async () => {
    const stranger = await signup(app, "text-stranger@example.com", "Other Text Org");
    const mine = json<any>(await createText({ name: "Mine", content: "Private company policy." }));
    const theirs = await inject({
      method: "GET", url: `/dashboard/v1/files/${mine.id}`, headers: { cookie: stranger.cookie },
    });
    expect(theirs.statusCode).toBe(404);
  });
});
