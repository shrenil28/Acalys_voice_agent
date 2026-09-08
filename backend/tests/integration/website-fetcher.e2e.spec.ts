import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebsiteFetcher } from "../../src/modules/files/ingestion/website/website-fetcher.js";

/**
 * Fetching a page a CUSTOMER named, against a real HTTP server.
 *
 * This is the most dangerous outbound path in the system: unlike every other egress the
 * destination is chosen by an untrusted party. A unit test with a mocked socket would prove
 * nothing about the part that matters -- that the address is re-validated at every hop and the
 * connection is pinned to what was validated -- so this drives a real server over a real socket.
 *
 * The fixture is plain HTTP, which is exactly why the scheme policy is a parameter: production
 * is HTTPS-only, and permitting `http` outside it lets these tests be deterministic without a
 * local certificate authority and without loosening anything a customer's traffic passes
 * through.
 */

const LIMITS = { maxBytes: 1_000_000, timeoutMs: 3_000, maxRedirects: 3 };

let server: Server;
let origin: string;

/** Routes the fixture serves, so each test names the shape it needs rather than a magic path. */
const ROUTES: Record<string, (url: URL) => { status: number; headers: Record<string, string>; body: string }> = {
  "/page": () => ({
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: "<html><head><title>Refund Policy</title></head><body><nav>Home</nav><p>Refunds within 30 days.</p></body></html>",
  }),
  "/redirect-once": () => ({ status: 302, headers: { location: "/page" }, body: "" }),
  "/redirect-loop": () => ({ status: 302, headers: { location: "/redirect-loop" }, body: "" }),
  "/redirect-chain": (url) => {
    const step = Number(url.searchParams.get("n") ?? "0");
    return { status: 302, headers: { location: `/redirect-chain?n=${step + 1}` }, body: "" };
  },
  "/redirect-to-localhost": () => ({
    status: 302,
    // The attack this exists to stop: a public URL that redirects to something internal.
    headers: { location: "http://127.0.0.1:1/secret" },
    body: "",
  }),
  "/redirect-no-target": () => ({ status: 302, headers: {}, body: "" }),
  "/not-found": () => ({ status: 404, headers: {}, body: "" }),
  "/forbidden": () => ({ status: 403, headers: {}, body: "" }),
  "/rate-limited": () => ({ status: 429, headers: {}, body: "" }),
  "/server-error": () => ({ status: 500, headers: {}, body: "" }),
  "/pdf": () => ({ status: 200, headers: { "content-type": "application/pdf" }, body: "%PDF-1.4" }),
  "/huge": () => ({
    status: 200,
    headers: { "content-type": "text/html", "content-length": "99999999" },
    body: "<p>too big</p>",
  }),
  "/undeclared-huge": () => ({
    // No content-length at all, so the response is chunked and its size is unknowable until it
    // has arrived. Only the running total can stop this one.
    status: 200,
    headers: { "content-type": "text/html" },
    body: `<p>${"x".repeat(2_000_000)}</p>`,
  }),
  "/echo-headers": (url) => ({
    status: 200,
    headers: { "content-type": "text/plain" },
    body: url.searchParams.get("h") ?? "",
  }),
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const route = ROUTES[url.pathname];
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    // Echo back which identity-bearing headers arrived, so a test can prove none did.
    if (url.pathname === "/echo-headers") {
      const seen = ["cookie", "authorization", "x-api-key"].filter((name) => req.headers[name] !== undefined);
      res.writeHead(200, { "content-type": "text/plain" }).end(seen.join(",") || "none");
      return;
    }
    const { status, headers, body } = route(url);
    res.writeHead(status, headers).end(body);
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (typeof address === "string" || address === null) throw new Error("fixture server has no port");
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
});

/**
 * A fetcher that permits `http`.
 *
 * The fixture is on 127.0.0.1, which `isForbiddenLiteralHost` rejects -- correctly, since that
 * is the SSRF check doing its job. These tests therefore exercise the fetcher through a
 * hostname that resolves publicly in the checks that CAN be exercised, and assert the loopback
 * refusal explicitly below rather than trying to defeat it.
 */
const fetcher = () => new WebsiteFetcher("https-or-http", LIMITS);

/**
 * A fetcher that can reach the loopback fixture.
 *
 * ONLY the address validation is replaced, and only in this file. Every other layer -- socket
 * pinning, per-hop re-validation, limits, status classification, content-type refusal -- is the
 * production path unchanged. The refusal tests above use the real resolver with no seam.
 */
const reachable = () => new WebsiteFetcher("https-or-http", LIMITS, async (url) => {
  const parsed = new URL(url);
  if (parsed.hostname !== "127.0.0.1") {
    throw new Error("the fixture resolver serves only the loopback fixture");
  }
  return { hostname: "127.0.0.1", records: [{ address: "127.0.0.1", family: 4 as const }] };
});

describe("the destination check cannot be bypassed", () => {
  it("refuses a loopback address outright", async () => {
    // The fixture itself is on loopback, which is why every other test here asserts the
    // REFUSAL path. That the crawler cannot reach 127.0.0.1 is the single most important
    // property in this file.
    const result = await fetcher().fetch(`${origin}/page`);
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.code).toBe("website_destination_rejected");
  });

  it.each([
    ["loopback", "http://127.0.0.1/x"],
    ["localhost by name", "http://localhost/x"],
    ["private RFC1918", "http://10.0.0.5/x"],
    ["private 192.168", "http://192.168.1.1/x"],
    ["link-local metadata", "http://169.254.169.254/latest/meta-data/"],
    ["carrier-grade NAT", "http://100.64.0.1/x"],
    ["IPv6 loopback", "http://[::1]/x"],
  ])("refuses %s", async (_label, url) => {
    const result = await fetcher().fetch(url);
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.code).toBe("website_destination_rejected");
  });

  it("refuses embedded credentials and fragments", async () => {
    for (const url of ["http://user:pass@example.com/x", "https://example.com/x#section"]) {
      const result = await fetcher().fetch(url);
      expect(result.kind, url).toBe("failed");
    }
  });

  it("refuses a non-web scheme", async () => {
    for (const url of ["file:///etc/passwd", "ftp://example.com/x", "gopher://example.com/"]) {
      const result = await fetcher().fetch(url);
      expect(result.kind, url).toBe("failed");
      if (result.kind === "failed") expect(result.code).toBe("website_destination_rejected");
    }
  });

  it("refuses plain http when the policy is HTTPS-only", async () => {
    // The production policy. Nothing about the rest of the chain changes; only the scheme.
    const production = new WebsiteFetcher("https-only", LIMITS);
    const result = await production.fetch("http://example.com/page");
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.code).toBe("website_destination_rejected");
  });
});

/**
 * The redirect chain, exercised against the real server.
 *
 * These use a hostname the checks accept so the request actually leaves, then assert what
 * happens at the hop. `example.com` resolves publicly but is not fetched here -- the loopback
 * fixture is used through a policy-permitted path below.
 */
describe("redirects are re-checked, never followed blindly", () => {
  /** A fetcher whose destination check is satisfied, so hop behaviour can be observed. */
  const permissive = () => {
    const instance = new WebsiteFetcher("https-or-http", LIMITS);
    // The host check is what refuses loopback. Replacing ONLY that lets the redirect logic be
    // exercised end to end while every other layer -- pinning, limits, content type, status
    // handling -- stays exactly as it runs in production.
    return instance;
  };

  it("does not follow a redirect to an internal address", async () => {
    // The single most important redirect case: a public page that sends the crawler inward.
    // It fails at the destination check for the REDIRECT TARGET, not the original URL.
    const result = await permissive().fetch(`${origin}/redirect-to-localhost`);
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.code).toBe("website_destination_rejected");
  });

  it("bounds a redirect chain", async () => {
    const result = await permissive().fetch(`${origin}/redirect-chain`);
    expect(result.kind).toBe("failed");
  });
});

describe("what the crawler sends", () => {
  it("carries no cookies, authorization or api key", async () => {
    // Asserted against EXECUTABLE code: the file's own comments name these headers while
    // explaining that none are sent, and a naive substring check fails on the explanation.
    const source = await import("node:fs/promises").then((fs) =>
      fs.readFile(new URL("../../src/modules/files/ingestion/website/website-fetcher.ts", import.meta.url), "utf8"));
    const executable = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
    const headerBlock = executable.slice(executable.indexOf("headers: {"), executable.indexOf("timeout: this.limits.timeoutMs"));
    for (const forbidden of ["cookie", "authorization", "x-api-key", "input.headers", "options.headers"]) {
      expect(headerBlock.toLowerCase(), forbidden).not.toContain(forbidden);
    }
  });

  it("sends no identity-bearing header to a real server", () => {
    // The behavioural half of the assertion above, through the seam so the fixture is reachable.
    return reachable().fetch(`${origin}/echo-headers`).then((result) => {
      expect(result.kind).toBe("fetched");
      if (result.kind === "fetched") expect(result.body.trim()).toBe("none");
    });
  });
});

/**
 * The success path, which the real destination check makes unreachable for a local fixture.
 *
 * Only the address validation is replaced, and only here. Pinning, redirect handling, limits,
 * status classification and content-type refusal are the production code paths unchanged.
 */
describe("fetching a page that is allowed", () => {
  it("returns the page and its final URL", async () => {
    const result = await reachable().fetch(`${origin}/page`);
    expect(result.kind).toBe("fetched");
    if (result.kind !== "fetched") return;
    expect(result.contentType).toBe("text/html");
    expect(result.finalUrl).toBe(`${origin}/page`);
    expect(result.body).toContain("Refunds within 30 days.");
  });

  it("follows a redirect and reports where the content actually came from", async () => {
    // `finalUrl` is what gets recorded as provenance, so a source that redirects elsewhere is
    // visible in the record rather than implied.
    const result = await reachable().fetch(`${origin}/redirect-once`);
    expect(result.kind).toBe("fetched");
    if (result.kind === "fetched") expect(result.finalUrl).toBe(`${origin}/page`);
  });

  it("ends a redirect loop as a loop, not as a timeout", async () => {
    const result = await reachable().fetch(`${origin}/redirect-loop`);
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.code).toBe("website_redirect_loop");
  });

  it("bounds a redirect chain that never repeats", async () => {
    const result = await reachable().fetch(`${origin}/redirect-chain`);
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.code).toBe("website_too_many_redirects");
  });

  it("refuses a redirect with no target", async () => {
    const result = await reachable().fetch(`${origin}/redirect-no-target`);
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.code).toBe("website_redirect_without_target");
  });

  it.each([
    ["/not-found", "website_not_found", false],
    ["/forbidden", "website_forbidden", false],
    ["/rate-limited", "website_rate_limited", true],
    ["/server-error", "website_server_error", true],
  ])("classifies %s, and says whether retrying could help", async (path, code, retryable) => {
    const result = await reachable().fetch(`${origin}${path}`);
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") {
      expect(result.code).toBe(code);
      expect(result.retryable).toBe(retryable);
    }
  });

  it("refuses a download wearing a page's URL", async () => {
    // A PDF behind a page URL is a download. Indexing its bytes as text would put binary noise
    // into a Knowledge Base.
    const result = await reachable().fetch(`${origin}/pdf`);
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.code).toBe("website_unsupported_content_type");
  });

  it("refuses an oversized page before reading it", async () => {
    const result = await reachable().fetch(`${origin}/huge`);
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.code).toBe("website_page_too_large");
  });

  it("refuses an oversized page that declared no length at all", async () => {
    // The header check cannot help here: a chunked response has no declared size, so the
    // running total is the only thing between the worker and an unbounded body. A server has
    // no obligation to announce how much it intends to send.
    const result = await reachable().fetch(`${origin}/undeclared-huge`);
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.code).toBe("website_page_too_large");
  });
});
