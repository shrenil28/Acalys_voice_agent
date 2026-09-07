import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";
import { buildPdf, initiateUpload, json, putContent, sha256, signup, uploadFile } from "../helpers/files-kb-fixtures.js";

/**
 * The File lifecycle end to end, against real PostgreSQL and real object storage.
 *
 * Ingestion is driven by calling the REAL consumer's `runOnce` rather than by a fake: the
 * lease, the attempt budget, the state transitions and the chunk writes are all the ones
 * that run in production. Only the scheduling is different, because a test should not wait
 * on a poll interval.
 */
describe.sequential("files lifecycle", () => {
  let app: NestFastifyApplication;
  let consumer: FileIngestionConsumer;
  let cookie: string;
  let orgId: string;
  let sql: ReturnType<typeof postgres>;

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);

  /** Runs the consumer until it has nothing left to do, so ingestion actually completes. */
  const drain = async (rounds = 6): Promise<void> => {
    for (let round = 0; round < rounds; round += 1) await consumer.runOnce("test-worker");
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    consumer = app.get(FileIngestionConsumer);
    const owner = await signup(app, "files-owner@example.com", "Files Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("reserves a file without storing anything, then stores and verifies the content", async () => {
    const body = Buffer.from("Acalys handles inbound support calls for retail customers.", "utf8");
    const initiated = await initiateUpload(app, cookie, { filename: "handbook.txt", body });
    expect(initiated.statusCode).toBe(201);
    const reserved = json<any>(initiated);

    // A reservation is not an upload. Nothing about it may claim stored content.
    expect(reserved.status).toBe("awaiting_upload");
    expect(reserved.sizeBytes).toBeNull();
    expect(reserved.checksumSha256).toBeNull();
    expect(reserved.upload.method).toBe("PUT");
    expect(reserved.upload.url).toBe(`/dashboard/v1/files/${reserved.id}/content`);

    const uploaded = json<any>(await putContent(app, cookie, reserved.id, body));
    expect(uploaded.status).toBe("uploaded");
    expect(uploaded.sizeBytes).toBe(body.byteLength);
    expect(uploaded.checksumSha256).toBe(sha256(body));
    // Sniffed, not taken from the `application/octet-stream` the reservation declared.
    expect(uploaded.mimeType).toBe("text/plain");
  });

  it("never returns the storage key, which is the object's address", async () => {
    const file = await uploadFile(app, cookie, "secrets.txt", "nothing secret, just the shape of the response");
    const listed = json<any>(await inject({ method: "GET", url: "/dashboard/v1/files", headers: { cookie } }));
    const fetched = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${file.id}`, headers: { cookie } }));

    for (const payload of [file, fetched, ...listed.items]) {
      expect(Object.keys(payload)).not.toContain("storageKey");
      expect(JSON.stringify(payload)).not.toContain("org/");
    }
  });

  it("ingests a text file into deterministic chunks and reaches ready", async () => {
    const paragraphs = Array.from({ length: 30 },
      (_, index) => `Paragraph ${index}: Acalys routes calls between assistants in a squad.`).join("\n\n");
    const file = await uploadFile(app, cookie, "routing.md", paragraphs);
    await drain();

    const ready = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${file.id}`, headers: { cookie } }));
    expect(ready.status).toBe("ready");
    expect(ready.parserId).toBe("text-v1:markdown");
    expect(ready.chunkCount).toBeGreaterThan(0);
    expect(ready.readyAt).not.toBeNull();

    const chunks = await sql`
      SELECT chunk_index, char_count, checksum_sha256, content FROM file_chunks
       WHERE file_id = ${file.id} ORDER BY chunk_index`;
    expect(chunks).toHaveLength(ready.chunkCount);
    // Ordinals are dense from zero: a gap would mean a chunk was lost between parse and insert.
    expect(chunks.map((chunk: any) => chunk.chunk_index)).toEqual(chunks.map((_: any, index: number) => index));
    for (const chunk of chunks) {
      expect(chunk.char_count).toBe(chunk.content.length);
      expect(chunk.checksum_sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("extracts text from a real PDF and records page provenance", async () => {
    const file = await uploadFile(app, cookie, "policy.pdf", buildPdf("Refunds are issued within fourteen days"));
    await drain();

    const ready = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${file.id}`, headers: { cookie } }));
    expect(ready.status).toBe("ready");
    expect(ready.mimeType).toBe("application/pdf");
    expect(ready.parserId).toBe("pdf-pdfjs-v1");

    const [chunk] = await sql`SELECT content, page_start, page_end FROM file_chunks WHERE file_id = ${file.id}`;
    expect(chunk!.content).toContain("Refunds are issued within fourteen days");
    expect(chunk!.page_start).toBe(1);
    expect(chunk!.page_end).toBe(1);
  });

  it("refuses content whose size or checksum contradicts the reservation", async () => {
    const promised = Buffer.from("the bytes that were promised", "utf8");
    const initiated = json<any>(await initiateUpload(app, cookie, { filename: "swap.txt", body: promised }));

    const substituted = await putContent(app, cookie, initiated.id,
      Buffer.from("entirely different bytes of the same length!", "utf8"));
    expect(substituted.statusCode).toBe(422);

    const truncated = await putContent(app, cookie, initiated.id, promised.subarray(0, 5));
    expect(truncated.statusCode).toBe(422);

    // Neither attempt may have advanced the File or stored anything.
    const still = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${initiated.id}`, headers: { cookie } }));
    expect(still.status).toBe("awaiting_upload");
  });

  /**
   * The size check standing ALONE.
   *
   * When a client supplies a checksum, the digest comparison catches a substitution first,
   * so it hides whether the size check works at all -- a mutation removing the size check
   * survived that test. A reservation made without a checksum has only the declared length
   * protecting it, which is exactly the case this covers.
   */
  it("refuses a wrong-sized upload even when no checksum was declared", async () => {
    const promised = Buffer.from("exactly these forty-four bytes were promised", "utf8");
    const initiated = json<any>(await initiateUpload(app, cookie,
      { filename: "unchecksummed.txt", body: promised, withChecksum: false }));

    const shorter = await putContent(app, cookie, initiated.id, promised.subarray(0, 10));
    expect(shorter.statusCode).toBe(422);
    expect(JSON.stringify(json<any>(shorter))).toContain("sizeBytes");

    const longer = await putContent(app, cookie, initiated.id,
      Buffer.concat([promised, Buffer.from(" and some more", "utf8")]));
    expect(longer.statusCode).toBe(422);

    const still = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${initiated.id}`, headers: { cookie } }));
    expect(still.status).toBe("awaiting_upload");

    // The exact promised length is accepted, so the check is a length equality and not a
    // blanket refusal that would pass this test for the wrong reason.
    const exact = await putContent(app, cookie, initiated.id, promised);
    expect(exact.statusCode).toBe(200);
  });

  it("rejects unsupported formats on their bytes, not their declared type or extension", async () => {
    const zipBytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64, 1)]);
    const initiated = json<any>(await initiateUpload(app, cookie,
      { filename: "report.txt", body: zipBytes, contentType: "text/plain" }));

    const rejected = await putContent(app, cookie, initiated.id, zipBytes);
    expect(rejected.statusCode).toBe(415);
    expect(json<any>(rejected).error.details.reason).toBe("unsupported_archive_format");

    // Nothing was stored, so no durable File may survive claiming content that never existed.
    const gone = await inject({ method: "GET", url: `/dashboard/v1/files/${initiated.id}`, headers: { cookie } });
    expect(gone.statusCode).toBe(404);
  });

  it("parses a PDF that lies about being plain text, and text that lies about being a PDF", async () => {
    const pdfBytes = buildPdf("Sniffed as a PDF despite the extension");
    const disguisedPdf = await uploadFile(app, cookie, "notes.txt", pdfBytes);
    const disguisedText = await uploadFile(app, cookie, "invoice.pdf",
      Buffer.from("This is prose that merely claims to be a PDF.", "utf8"));
    await drain();

    const asPdf = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${disguisedPdf.id}`, headers: { cookie } }));
    const asText = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${disguisedText.id}`, headers: { cookie } }));
    expect(asPdf.parserId).toBe("pdf-pdfjs-v1");
    // A `.pdf` extension over prose parses as text rather than failing as a broken PDF.
    expect(asText.parserId).toBe("text-v1:text");
  });

  it("sanitizes an uploaded filename into a display name that is not a path", async () => {
    const file = await uploadFile(app, cookie, "../../../etc/passwd", "traversal attempt");
    expect(file.originalFilename).toBe("passwd");
    expect(file.name).toBe("passwd");

    const [row] = await sql`SELECT storage_key FROM files WHERE id = ${file.id}`;
    // The key is derived from identifiers, never from anything the client supplied.
    expect(row!.storage_key).toMatch(new RegExp(`^org/${orgId}/files/${file.id}/[0-9a-f]{32}$`));
  });

  it("serves downloads as an attachment that cannot render in the dashboard origin", async () => {
    const content = "<script>alert(1)</script> not markup that should ever execute";
    const file = await uploadFile(app, cookie, "page.txt", content);
    const response = await inject({ method: "GET", url: `/dashboard/v1/files/${file.id}/content`, headers: { cookie } });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-disposition"]).toContain("attachment");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.body).toBe(content);
  });

  it("replays an identical upload initiation instead of creating a second file", async () => {
    const body = Buffer.from("idempotent initiation", "utf8");
    const key = "fixed-initiation-key";
    const first = json<any>(await initiateUpload(app, cookie, { filename: "once.txt", body }, key));
    const second = json<any>(await initiateUpload(app, cookie, { filename: "once.txt", body }, key));
    expect(second.id).toBe(first.id);

    // The same key describing a different request is a conflict, not a silent replay.
    const conflicting = await initiateUpload(app, cookie,
      { filename: "different.txt", body }, key);
    expect(conflicting.statusCode).toBe(409);
    expect(json<any>(conflicting).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("treats a re-sent identical upload as the same request and a different one as a conflict", async () => {
    const body = Buffer.from("retry me", "utf8");
    const initiated = json<any>(await initiateUpload(app, cookie, { filename: "retry.txt", body }));
    const first = json<any>(await putContent(app, cookie, initiated.id, body));

    const replay = await putContent(app, cookie, initiated.id, body);
    expect(replay.statusCode).toBe(200);
    expect(json<any>(replay).revision).toBe(first.revision);

    const different = await putContent(app, cookie, initiated.id, Buffer.from("other bytes", "utf8"));
    expect(different.statusCode).toBe(409);
    expect(json<any>(different).error.code).toBe("FILE_ALREADY_UPLOADED");
  });

  it("converges instead of duplicating when a crashed attempt is resumed at the same version", async () => {
    const body = Array.from({ length: 20 },
      (_, i) => `Fact ${i} about call routing and escalation policy.`).join("\n\n");
    const initiated = json<any>(await initiateUpload(app, cookie,
      { filename: "resumed.md", body: Buffer.from(body, "utf8") }));
    await putContent(app, cookie, initiated.id, Buffer.from(body, "utf8"));

    /**
     * Reproduce a worker that died mid-pipeline.
     *
     * `uploaded -> processing` is exactly the transition the consumer performs when it
     * claims a File, so this is the real state a crashed attempt leaves behind -- not a
     * state forced past the lifecycle guard. The stale chunk at a high ordinal stands in
     * for output the dead attempt had already written.
     */
    await sql`UPDATE files SET status = 'processing', processing_version = 1,
                               revision = revision + 1 WHERE id = ${initiated.id}`;
    await sql`
      INSERT INTO file_chunks (org_id, file_id, processing_version, chunk_index, content,
                               char_count, token_estimate, checksum_sha256, start_offset, end_offset)
      SELECT ${orgId}, ${initiated.id}, 1, 900, c.text, char_length(c.text), 11, repeat('a', 64), 0, char_length(c.text)
        FROM (SELECT 'orphaned output from the attempt that died'::text AS text) c`;

    await drain();

    const ready = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${initiated.id}`, headers: { cookie } }));
    expect(ready.status).toBe("ready");

    const chunks = await sql`
      SELECT chunk_index, content FROM file_chunks WHERE file_id = ${initiated.id} ORDER BY chunk_index`;
    // The resumed attempt's output is the whole truth: the dead attempt's trailing chunk is
    // gone, and the ordinals are dense from zero with no duplicates.
    expect(chunks).toHaveLength(ready.chunkCount);
    expect(chunks.map((chunk: any) => chunk.chunk_index)).toEqual(chunks.map((_: any, i: number) => i));
    expect(chunks.some((chunk: any) => chunk.content.includes("orphaned output"))).toBe(false);
    expect(chunks[0]!.content).toContain("Fact 0");
  });

  /**
   * Chunk supersession is DEFENSIVE, not a path the API can reach today.
   *
   * `persist` writes a version's chunks and sets `ready` in one transaction, and `ready` is
   * terminal apart from deletion, so chunks belonging to two processing versions cannot
   * arise through any sequence of real requests. This test seeds that state directly and
   * proves the cleanup works anyway -- and is labelled as such, because a test that implied
   * it was reproducing customer behaviour would be claiming more than it verifies.
   */
  it("discards chunks from a superseded processing version if any ever exist", async () => {
    const body = "content whose chunks belong to exactly one version";
    const initiated = json<any>(await initiateUpload(app, cookie,
      { filename: "superseded.txt", body: Buffer.from(body, "utf8") }));
    await putContent(app, cookie, initiated.id, Buffer.from(body, "utf8"));

    await sql`UPDATE files SET status = 'processing', processing_version = 2,
                               revision = revision + 1 WHERE id = ${initiated.id}`;
    await sql`
      INSERT INTO file_chunks (org_id, file_id, processing_version, chunk_index, content,
                               char_count, token_estimate, checksum_sha256, start_offset, end_offset)
      SELECT ${orgId}, ${initiated.id}, 1, 0, c.text, char_length(c.text), 9, repeat('b', 64), 0, char_length(c.text)
        FROM (SELECT 'content from a superseded version'::text AS text) c`;

    await drain();

    const versions = await sql`
      SELECT DISTINCT processing_version FROM file_chunks WHERE file_id = ${initiated.id}`;
    expect(versions).toHaveLength(1);
    expect(versions[0]!.processing_version).toBe(2);
  });

  it("deletes a file, purges its object, and leaves no chunks behind", async () => {
    const file = await uploadFile(app, cookie, "temporary.txt", "content that will be deleted");
    await drain();
    const [stored] = await sql`SELECT storage_key FROM files WHERE id = ${file.id}`;

    const deleted = await inject({ method: "DELETE", url: `/dashboard/v1/files/${file.id}`, headers: { cookie } });
    expect(deleted.statusCode).toBe(204);

    // Immediately invisible, and gone from every read path, before the purge even runs.
    expect((await inject({ method: "GET", url: `/dashboard/v1/files/${file.id}`, headers: { cookie } })).statusCode).toBe(404);
    expect(await sql`SELECT 1 FROM file_chunks WHERE file_id = ${file.id}`).toHaveLength(0);

    const [beforePurge] = await sql`SELECT status FROM files WHERE id = ${file.id}`;
    expect(beforePurge!.status).toBe("deleting");

    await drain();
    const [afterPurge] = await sql`SELECT status FROM files WHERE id = ${file.id}`;
    expect(afterPurge!.status).toBe("deleted");

    const { existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    expect(existsSync(join(process.env.FILE_STORAGE_FILESYSTEM_ROOT!, stored!.storage_key))).toBe(false);

    // Deleting again is a no-op, not an error: a retried client must not see a failure.
    expect((await inject({ method: "DELETE", url: `/dashboard/v1/files/${file.id}`, headers: { cookie } })).statusCode).toBe(404);
  });

  it("fails a file whose text cannot be extracted, and retries only from failed", async () => {
    const scan = buildPdf("");
    const file = await uploadFile(app, cookie, "scan.pdf", scan);
    await drain();

    const failed = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${file.id}`, headers: { cookie } }));
    expect(failed.status).toBe("failed");
    expect(failed.errorCode).toBe("pdf_no_extractable_text");
    // The diagnostic explains the cause without echoing any document content.
    expect(failed.errorMessage).toContain("no extractable text layer");

    const retried = await inject({
      method: "POST", url: `/dashboard/v1/files/${file.id}/ingestion/retry`, headers: { cookie },
    });
    expect(retried.statusCode).toBe(201);
    expect(json<any>(retried).processingVersion).toBe(failed.processingVersion + 1);
  });

  it("refuses to retry a file that is not failed", async () => {
    const file = await uploadFile(app, cookie, "healthy.txt", "this file ingests cleanly");
    await drain();
    const response = await inject({
      method: "POST", url: `/dashboard/v1/files/${file.id}/ingestion/retry`, headers: { cookie },
    });
    expect(response.statusCode).toBe(409);
    expect(json<any>(response).error.code).toBe("FILE_NOT_RETRYABLE");
  });

  it("reclaims an upload reservation whose window has closed", async () => {
    const body = Buffer.from("never uploaded", "utf8");
    const initiated = json<any>(await initiateUpload(app, cookie, { filename: "abandoned.txt", body }));
    await sql`UPDATE files SET upload_expires_at = clock_timestamp() - interval '1 hour' WHERE id = ${initiated.id}`;

    const { FileIngestionService } = await import("../../src/modules/files/ingestion/file-ingestion.service.js");
    await app.get(FileIngestionService).reapAbandonedUploads();

    expect(await sql`SELECT 1 FROM files WHERE id = ${initiated.id}`).toHaveLength(0);
  });
});
