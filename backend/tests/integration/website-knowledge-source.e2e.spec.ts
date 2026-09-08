import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";
import { WebsiteFetcher } from "../../src/modules/files/ingestion/website/website-fetcher.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";

/**
 * A web page as a Knowledge Base source, end to end.
 *
 * ## What is real here, and what is not
 *
 * Everything except the address check. The fetcher's own suite drives the REAL resolver against
 * a real socket and proves it refuses loopback, private ranges, redirects to internal addresses
 * and oversized bodies -- which is precisely why a local fixture cannot be fetched through the
 * production wiring, and why this file swaps the resolver on the container's instance.
 *
 * Two things are bent, both confined to this suite and both only about WHERE a request goes:
 * the fetcher's address resolver accepts the fixture, and a source created through the real
 * endpoint is repointed at it afterwards. Nothing else is stubbed -- the row, the job, the
 * ingestion branch, HTML extraction, chunking, embedding, the provenance and the retrieval are
 * the production path. Without the bend none of that would be exercised at all, because the
 * real check refuses loopback in both places, which is itself asserted below.
 */
describe.sequential("website knowledge sources", () => {
  let app: NestFastifyApplication;
  let consumer: FileIngestionConsumer;
  let cookie: string;
  let sql: ReturnType<typeof postgres>;
  let server: Server;
  let origin: string;

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const drain = async (rounds = 6): Promise<void> => {
    for (let round = 0; round < rounds; round += 1) await consumer.runOnce("test-worker");
  };

  const createWebsite = (payload: unknown, key = `web-${Math.random().toString(36).slice(2, 10)}`) =>
    inject({
      method: "POST", url: "/dashboard/v1/files/website",
      headers: { cookie, "idempotency-key": key },
      payload,
    });

  /** A public URL, for the paths that never fetch. The API refuses loopback, correctly. */
  const PUBLIC_URL = "https://docs.example.com/policy";

  /**
   * A website source aimed at the loopback fixture.
   *
   * Created through the REAL endpoint -- row, audit, event, idempotency and the ingestion job
   * all written exactly as production writes them -- and only then repointed at the fixture.
   * The API refuses a loopback URL at creation, which is the SSRF check working and is asserted
   * below, so the destination has to be redirected after the fact for the INGESTION path to be
   * reachable at all: fetch, extraction, chunking, provenance and retrieval.
   */
  const seedWebsiteRow = async (path: string): Promise<string> => {
    const created = json<any>(await createWebsite({ url: PUBLIC_URL, name: `Fixture ${path}` }));
    expect(created.id, `seed ${path}`).toBeTruthy();
    await sql`UPDATE files SET source_url = ${`${origin}${path}`} WHERE id = ${created.id}`;
    return created.id as string;
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/policy") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
          `<html><head><title>Refund Policy</title></head><body>
             <nav>Home Products Pricing</nav>
             <main><h1>Refunds</h1><p>Refunds are issued within 30 days of purchase.</p>
             <p>Express orders are refunded to the original payment method.</p></main>
             <footer>Copyright 2026</footer>
           </body></html>`,
        );
        return;
      }
      if (req.url === "/plain") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(
          "<title>Not a title</title>\nSupport hours are 9am to 5pm.",
        );
        return;
      }
      if (req.url === "/moved") {
        res.writeHead(302, { location: "/policy" }).end();
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (typeof address === "string" || address === null) throw new Error("fixture server has no port");
    origin = `http://127.0.0.1:${address.port}`;

    await recreateTestDatabase();
    app = await createIntegrationApp();
    consumer = app.get(FileIngestionConsumer);

    // Only the address check is replaced, and only for the loopback fixture. Every other layer
    // -- pinning, per-hop redirect re-validation, limits, status and content-type handling --
    // is the production path, and the real check is exercised in website-fetcher.e2e.spec.ts.
    const fetcher = app.get(WebsiteFetcher) as unknown as {
      resolveAddresses: (url: string) => Promise<unknown>;
    };
    fetcher.resolveAddresses = async (url: string) => {
      const parsed = new URL(url);
      if (parsed.hostname !== "127.0.0.1") throw new Error("only the fixture is reachable");
      return { hostname: "127.0.0.1", records: [{ address: "127.0.0.1", family: 4 as const }] };
    };

    const owner = await signup(app, "website-owner@example.com", "Website Org");
    cookie = owner.cookie;
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });

  it("creates knowing only where to look", async () => {
    // Nothing is fetched during the request: an outbound call to a customer-named host must
    // not happen on the API's request path, which is what the ingestion worker exists for.
    const response = await createWebsite({ url: PUBLIC_URL });
    expect(response.statusCode).toBe(201);
    const created = json<any>(response);

    expect(created.source).toBe("website");
    expect(created.sourceUrl).toBe(PUBLIC_URL);
    expect(created.sourceMode).toBe("single_page");
    // Not fetched yet, so nothing may claim otherwise.
    expect(created.sourceResolvedUrl).toBeNull();
    expect(created.sourceFetchedAt).toBeNull();
    expect(created.chunkCount).toBeNull();
  });

  it("refuses a URL the crawler may not reach, before creating anything", async () => {
    // The shape check runs in the request, so an obviously private destination never becomes a
    // row that fails later.
    for (const url of ["http://127.0.0.1/x", "http://169.254.169.254/latest/meta-data/", "file:///etc/passwd"]) {
      const response = await createWebsite({ url });
      expect(response.statusCode, url).toBe(422);
    }
  });

  it("fetches, extracts readable text and becomes searchable", async () => {
    const id = await seedWebsiteRow("/policy");
    await drain();

    const [row] = await sql<{
      status: string; chunk_count: number; parser_id: string; text_content: string;
      source_resolved_url: string; source_pages: Array<{ pageNumber: number; url: string }>;
    }[]>`
      SELECT status, chunk_count, parser_id, text_content, source_resolved_url, source_pages
        FROM files WHERE id = ${id}
    `;
    expect(row!.status).toBe("ready");
    expect(row!.parser_id).toBe("website-source");

    // The title leads, because it is usually the most answer-shaped line on a page.
    expect(row!.text_content).toContain("Refund Policy");
    expect(row!.text_content).toContain("Refunds are issued within 30 days");
    // Navigation and footer are boilerplate that repeats on every page of a site; leaving them
    // in would make every page's embedding look alike.
    expect(row!.text_content).not.toContain("Pricing");
    expect(row!.text_content).not.toContain("Copyright 2026");

    expect(row!.source_pages).toEqual([{ pageNumber: 1, url: `${origin}/policy` }]);

    const queried = await inject({
      method: "POST", url: "/dashboard/v1/knowledge-base/query", headers: { cookie },
      payload: { fileIds: [id], query: "how long do I have to get a refund", topK: 3 },
    });
    expect(queried.statusCode).toBe(200);
    expect(json<any>(queried).results.length).toBeGreaterThan(0);
  });

  it("records where the content actually came from after a redirect", async () => {
    // `source_url` is what the customer asked for and is never rewritten; `source_resolved_url`
    // is where the bytes came from. Keeping them apart is what makes a source that quietly
    // redirects elsewhere visible rather than implied.
    const id = await seedWebsiteRow("/moved");
    await drain();

    const [row] = await sql<{ source_url: string; source_resolved_url: string; status: string }[]>`
      SELECT source_url, source_resolved_url, status FROM files WHERE id = ${id}
    `;
    expect(row!.status).toBe("ready");
    expect(row!.source_url).toBe(`${origin}/moved`);
    expect(row!.source_resolved_url).toBe(`${origin}/policy`);
  });

  it("fails with a reason a customer can act on, never the site's own words", async () => {
    const id = await seedWebsiteRow("/missing");
    await drain();

    const [row] = await sql<{ status: string; error_code: string; error_message: string }[]>`
      SELECT status, error_code, error_message FROM files WHERE id = ${id}
    `;
    expect(row!.status).toBe("failed");
    expect(row!.error_code).toBe("website_not_found");
    // Acalys' words about a category. An upstream body is third-party text that would reach a
    // customer through this field.
    expect(row!.error_message).toBe("The page could not be found.");
  });

  it("does not mistake markup in a plain-text page for its title", async () => {
    // The title is promoted to the top of the document so a retrieval hit carries the page's
    // name. In a text/plain body a literal <title> is something the author typed, and treating
    // it as the page's name would put a stray line into every chunk that starts there.
    const id = await seedWebsiteRow("/plain");
    await drain();

    const [row] = await sql<{ status: string; text_content: string }[]>`
      SELECT status, text_content FROM files WHERE id = ${id}
    `;
    expect(row!.status).toBe("ready");
    expect(row!.text_content).toBe("<title>Not a title</title>\nSupport hours are 9am to 5pm.");
  });

  it("never claims to be an uploaded file", async () => {
    const created = json<any>(await createWebsite({ url: PUBLIC_URL }));
    const [row] = await sql<Record<string, unknown>[]>`
      SELECT storage_key, storage_provider, mime_type, declared_mime_type, original_filename,
             declared_size_bytes, upload_expires_at
        FROM files WHERE id = ${created.id}
    `;
    for (const [column, value] of Object.entries(row!)) expect(value, column).toBeNull();
  });

  it("has no original object to download", async () => {
    const created = json<any>(await createWebsite({ url: PUBLIC_URL }));
    const response = await inject({
      method: "GET", url: `/dashboard/v1/files/${created.id}/content`, headers: { cookie },
    });
    expect(response.statusCode).toBe(409);
    expect(json<any>(response).error?.code).toBe("FILE_NOT_AN_UPLOAD");
  });

  it("answers a replayed request with the original source", async () => {
    const key = `replay-${Math.random().toString(36).slice(2, 10)}`;
    const payload = { url: PUBLIC_URL, name: "Replayed page" };
    const first = json<any>(await createWebsite(payload, key));
    const second = json<any>(await createWebsite(payload, key));
    expect(second.id).toBe(first.id);
  });

  it("accepts only a mode the crawler actually honours", async () => {
    // `single_page` is the one implemented mode. Accepting `crawl_path` before a crawler
    // exists would store configuration nothing acts on.
    const response = await createWebsite({ url: PUBLIC_URL, mode: "crawl_path" });
    expect(response.statusCode).toBe(422);
  });
});
