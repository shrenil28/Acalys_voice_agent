import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";
import {
  MalwareScanUnavailableError,
  MalwareScanner,
} from "../../src/modules/files/scanning/malware-scanner.js";
import { initiateUpload, json, putContent, signup, uploadFile } from "../helpers/files-kb-fixtures.js";

/**
 * Malware rejection, background re-index, and retrieval filters, end to end.
 *
 * The scanner is driven through the real injected `MalwareScanner`, whose `scan` is stubbed
 * per test. Stubbing the verdict rather than the daemon is deliberate: what these tests are
 * about is what the Files domain DOES with a verdict, and standing up ClamAV would test
 * ClamAV instead.
 */
describe.sequential("files hardening", () => {
  let app: NestFastifyApplication;
  let consumer: FileIngestionConsumer;
  let scanner: MalwareScanner;
  let sql: ReturnType<typeof postgres>;
  let cookie: string;

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const drain = async (rounds = 6) => {
    for (let i = 0; i < rounds; i += 1) await consumer.runOnce("test-worker");
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    consumer = app.get(FileIngestionConsumer);
    scanner = app.get(MalwareScanner);
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    cookie = (await signup(app, "hardening@example.com", "Hardening Org")).cookie;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("rejects infected content and stores nothing", async () => {
    vi.spyOn(scanner, "scan").mockResolvedValueOnce({ clean: false, signature: "Eicar-Test-Signature" });
    const body = Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*", "utf8");
    const initiated = json<any>(await initiateUpload(app, cookie, { filename: "eicar.txt", body }));

    const rejected = await putContent(app, cookie, initiated.id, body);
    expect(rejected.statusCode).toBe(422);
    const error = json<any>(rejected).error;
    expect(error.code).toBe("FILE_MALWARE_DETECTED");
    // The signature is scanner vocabulary, useful and safe. The content must not come back.
    expect(error.details.signature).toBe("Eicar-Test-Signature");
    expect(JSON.stringify(error)).not.toContain("EICAR-STANDARD");

    // No durable File, and no object: the scan runs before anything is written.
    expect((await inject({ method: "GET", url: `/dashboard/v1/files/${initiated.id}`, headers: { cookie } })).statusCode).toBe(404);
    const [row] = await sql`SELECT storage_key FROM files WHERE id = ${initiated.id}`;
    expect(row).toBeUndefined();
  });

  it("refuses the upload when the scanner is unreachable, and keeps the reservation", async () => {
    vi.spyOn(scanner, "scan").mockRejectedValueOnce(new MalwareScanUnavailableError("clamd unreachable"));
    const body = Buffer.from("a perfectly ordinary document", "utf8");
    const initiated = json<any>(await initiateUpload(app, cookie, { filename: "ordinary.txt", body }));

    const refused = await putContent(app, cookie, initiated.id, body);
    // 503 retryable, NOT an acceptance. Accepting unscanned content during a scanner outage
    // is precisely the failure a scanner exists to prevent -- an outage is when an attacker
    // would retry.
    expect(refused.statusCode).toBe(503);
    expect(json<any>(refused).error.code).toBe("FILE_SCAN_UNAVAILABLE");

    // The reservation survives, so the client can simply retry once the scanner returns.
    const still = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${initiated.id}`, headers: { cookie } }));
    expect(still.status).toBe("awaiting_upload");

    const accepted = await putContent(app, cookie, initiated.id, body);
    expect(accepted.statusCode).toBe(200);
  });

  it("re-indexes a ready file without taking it out of retrieval", async () => {
    const file = await uploadFile(app, cookie, "policy.md",
      "Refunds are issued within thirty days of purchase and returned to the original method.");
    await drain();

    const before = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${file.id}`, headers: { cookie } }));
    expect(before.status).toBe("ready");
    expect(before.embeddingModel).toBe("deterministic:acalys-hash-v1:256");

    const queued = json<any>(await inject({
      method: "POST", url: `/dashboard/v1/files/${file.id}/reindex`, headers: { cookie },
    }));
    // Still ready, still serving. A rebuild that moved the file to `processing` would make
    // every Assistant using it answer from nothing for the duration.
    expect(queued.status).toBe("ready");
    expect(queued.reindexing).toBe(true);

    const during = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/knowledge-base/query",
      headers: { cookie }, payload: { fileIds: [file.id], query: "refund within thirty days" },
    }));
    expect(during.results.length).toBeGreaterThan(0);

    await drain();
    const after = json<any>(await inject({ method: "GET", url: `/dashboard/v1/files/${file.id}`, headers: { cookie } }));
    expect(after.status).toBe("ready");
    expect(after.reindexing).toBe(false);
    // The version advanced, and exactly one version's chunks survive.
    expect(after.processingVersion).toBe(before.processingVersion + 1);
    const versions = await sql`SELECT DISTINCT processing_version FROM file_chunks WHERE file_id = ${file.id}`;
    expect(versions).toHaveLength(1);
    expect(versions[0]!.processing_version).toBe(after.processingVersion);
  });

  it("is idempotent while a rebuild is already in flight", async () => {
    const file = await uploadFile(app, cookie, "twice.md", "Content that will be re-indexed twice at once.");
    await drain();

    const first = json<any>(await inject({ method: "POST", url: `/dashboard/v1/files/${file.id}/reindex`, headers: { cookie } }));
    const second = json<any>(await inject({ method: "POST", url: `/dashboard/v1/files/${file.id}/reindex`, headers: { cookie } }));
    // Two concurrent rebuilds would race to claim the same target version.
    expect(second.revision).toBe(first.revision);
    await drain();
  });

  it("refuses to re-index a file that is not ready", async () => {
    const body = Buffer.from("reserved but never uploaded", "utf8");
    const initiated = json<any>(await initiateUpload(app, cookie, { filename: "pending.txt", body }));
    const refused = await inject({ method: "POST", url: `/dashboard/v1/files/${initiated.id}/reindex`, headers: { cookie } });
    expect(refused.statusCode).toBe(409);
    expect(json<any>(refused).error.code).toBe("FILE_NOT_REINDEXABLE");
  });

  it("narrows retrieval with allowlisted filters only", async () => {
    const text = await uploadFile(app, cookie, "shipping.md", "Express shipping is next day when ordered before noon.");
    await drain();

    const unfiltered = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/knowledge-base/query",
      headers: { cookie }, payload: { fileIds: [text.id], query: "shipping speed" },
    }));
    expect(unfiltered.results.length).toBeGreaterThan(0);
    // The response says which backend answered, because exact and approximate differ.
    expect(["exact", "pgvector"]).toContain(unfiltered.index);

    const wrongType = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/knowledge-base/query",
      headers: { cookie },
      payload: { fileIds: [text.id], query: "shipping speed", filters: { mimeTypes: ["application/pdf"] } },
    }));
    expect(wrongType.results).toEqual([]);

    const future = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/knowledge-base/query",
      headers: { cookie },
      payload: { fileIds: [text.id], query: "shipping speed", filters: { createdAfter: "2099-01-01T00:00:00Z" } },
    }));
    expect(future.results).toEqual([]);

    // Anything outside the allowlist is refused rather than passed toward SQL.
    for (const filters of [
      { mimeTypes: ["application/x-msdownload"] },
      { orderBy: "name" },
      { createdAfter: "not-a-date" },
      { createdAfter: "2030-01-01T00:00:00Z", createdBefore: "2020-01-01T00:00:00Z" },
    ]) {
      const rejected = await inject({
        method: "POST", url: "/dashboard/v1/knowledge-base/query",
        headers: { cookie }, payload: { fileIds: [text.id], query: "x", filters },
      });
      expect(rejected.statusCode).toBe(422);
    }
  });
});
