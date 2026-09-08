import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import {
  resolvePublicWebAddresses,
  type OutboundSchemePolicy,
} from "../../../../common/security/outbound-http.js";

/**
 * Fetching a page a CUSTOMER named.
 *
 * This is the most dangerous outbound path in the system: unlike every other egress, the
 * destination is chosen by an untrusted party. The whole safety argument is that a URL is never
 * trusted because it passed a check once -- it is re-checked at every hop, and the socket is
 * pinned to the address that was actually validated.
 *
 * ```text
 * scheme permitted
 *   -> literal host not forbidden      (isForbiddenLiteralHost)
 *   -> DNS resolved
 *   -> EVERY resolved address public
 *   -> connection pinned to those addresses    <- defeats DNS rebinding
 *   -> redirect?  the target starts this chain again from the top
 * ```
 *
 * Redirects are the part that is easy to get wrong. A client that follows them itself validates
 * the first URL and then goes wherever it is sent, which turns one checked destination into an
 * unchecked one -- so they are never followed automatically here. Each `Location` re-enters the
 * chain as if the customer had typed it.
 */

export type WebsiteFetchLimits = {
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly maxRedirects: number;
};

export type WebsiteFetchOutcome =
  | {
      readonly kind: "fetched";
      /** Where the content actually came from, after redirects. Recorded as provenance. */
      readonly finalUrl: string;
      readonly contentType: string;
      readonly body: string;
    }
  | {
      readonly kind: "failed";
      /** A bounded machine-readable code. Never an upstream body or a resolved address. */
      readonly code: string;
      readonly retryable: boolean;
    };

/** Only these render as documents. Anything else is a download, not a page. */
const TEXTUAL_CONTENT_TYPES = ["text/html", "application/xhtml+xml", "text/plain", "text/markdown"];

/** How a destination is validated and resolved. Exists so tests can reach a local fixture. */
export type AddressResolver = (
  url: string,
  policy: OutboundSchemePolicy,
) => Promise<{ hostname: string; records: Array<{ address: string; family: 4 | 6 }> }>;

export class WebsiteFetcher {
  constructor(
    private readonly policy: OutboundSchemePolicy,
    private readonly limits: WebsiteFetchLimits,
    /**
     * A TEST SEAM, and deliberately not configuration.
     *
     * The default is the real check, and nothing in the module wiring passes anything else --
     * so no deployment can weaken it, whatever its environment says. It exists because the
     * check correctly refuses loopback, which means a local fixture server cannot otherwise be
     * used to exercise the success path at all: fetch, redirect handling, limits, content-type
     * refusal and the parse that follows would have no end-to-end coverage.
     *
     * The refusal behaviour itself is tested against the REAL resolver, with no seam.
     */
    private readonly resolveAddresses: AddressResolver = resolvePublicWebAddresses,
  ) {}

  async fetch(startUrl: string): Promise<WebsiteFetchOutcome> {
    let url = startUrl;
    // Redirect targets seen so far, so a cycle ends as a cycle rather than as a timeout.
    const visited = new Set<string>([startUrl]);

    for (let hop = 0; hop <= this.limits.maxRedirects; hop += 1) {
      const attempt = await this.fetchOnce(url);
      if (attempt.kind !== "redirect") return attempt;

      const next = attempt.location;
      if (visited.has(next)) return { kind: "failed", code: "website_redirect_loop", retryable: false };
      visited.add(next);
      url = next;
    }
    return { kind: "failed", code: "website_too_many_redirects", retryable: false };
  }

  private async fetchOnce(
    url: string,
  ): Promise<WebsiteFetchOutcome | { kind: "redirect"; location: string }> {
    let resolved;
    try {
      // The full chain, for THIS url -- not only for the one the customer typed.
      resolved = await this.resolveAddresses(url, this.policy);
    } catch {
      // Deliberately no cause: a resolver error can echo a hostname or an address, and this
      // code is stored on the File and shown to the customer.
      return { kind: "failed", code: "website_destination_rejected", retryable: false };
    }

    const parsed = new URL(url);
    const secure = parsed.protocol === "https:";
    const pinned = resolved.records[0]!;
    const request = secure ? httpsRequest : httpRequest;

    return new Promise((resolve) => {
      let settled = false;
      let deadline: NodeJS.Timeout | undefined;
      const finish = (result: WebsiteFetchOutcome | { kind: "redirect"; location: string }) => {
        if (settled) return;
        settled = true;
        if (deadline) clearTimeout(deadline);
        resolve(result);
      };

      const req = request({
        hostname: resolved.hostname,
        port: parsed.port ? Number(parsed.port) : (secure ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        // Pin to the address just validated. Node would otherwise resolve again, and a
        // rebinding answer between the two lookups is the entire attack this defeats.
        lookup: (_hostname, _options, callback) => { callback(null, pinned.address, pinned.family); },
        headers: {
          // No cookies, no authorization, no customer-supplied headers. This request carries
          // no identity, so a crawled page can never reach something only Acalys could see.
          accept: TEXTUAL_CONTENT_TYPES.join(", "),
          "accept-encoding": "identity",
          "user-agent": "Acalys-KnowledgeBase/1.0 (+https://acalys.ai/crawler)",
        },
        timeout: this.limits.timeoutMs,
      }, (res) => {
        const status = res.statusCode ?? 0;

        if (status >= 300 && status < 400) {
          const location = res.headers.location;
          res.resume();
          if (!location) return finish({ kind: "failed", code: "website_redirect_without_target", retryable: false });
          let absolute: string;
          try {
            // Resolved against the CURRENT url, so a relative Location cannot escape parsing.
            absolute = new URL(location, url).toString();
          } catch {
            return finish({ kind: "failed", code: "website_redirect_unparseable", retryable: false });
          }
          return finish({ kind: "redirect", location: absolute });
        }

        if (status === 401 || status === 403) {
          res.resume();
          return finish({ kind: "failed", code: "website_forbidden", retryable: false });
        }
        if (status === 404 || status === 410) {
          res.resume();
          return finish({ kind: "failed", code: "website_not_found", retryable: false });
        }
        if (status === 429) {
          res.resume();
          return finish({ kind: "failed", code: "website_rate_limited", retryable: true });
        }
        if (status >= 500) {
          res.resume();
          return finish({ kind: "failed", code: "website_server_error", retryable: true });
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return finish({ kind: "failed", code: "website_unexpected_status", retryable: false });
        }

        const contentType = String(res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
        if (!TEXTUAL_CONTENT_TYPES.includes(contentType)) {
          // A PDF or an image behind a page URL is a download, not a page. Refusing keeps the
          // crawler from silently indexing bytes nobody meant to publish as text.
          res.resume();
          return finish({ kind: "failed", code: "website_unsupported_content_type", retryable: false });
        }

        // Declared length is checked first so an oversized body is refused before it is read,
        // and the running total is checked as chunks arrive because the header can lie.
        const declared = Number(res.headers["content-length"] ?? "0");
        if (Number.isFinite(declared) && declared > this.limits.maxBytes) {
          res.resume();
          return finish({ kind: "failed", code: "website_page_too_large", retryable: false });
        }

        const chunks: Buffer[] = [];
        let received = 0;
        res.on("data", (chunk: Buffer) => {
          received += chunk.byteLength;
          if (received > this.limits.maxBytes) {
            // Settle BEFORE destroying. `req.destroy()` emits `error` synchronously, and the
            // error handler would otherwise win the race and report the page as unreachable --
            // sending an operator to look at the network for what is actually a size refusal.
            finish({ kind: "failed", code: "website_page_too_large", retryable: false });
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => finish({
          kind: "fetched",
          finalUrl: url,
          contentType,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
        res.on("error", () => finish({ kind: "failed", code: "website_read_failed", retryable: true }));
      });

      // Node's `timeout` is an inactivity timeout, not a wall-clock deadline: a server that
      // dribbles a byte at a time would otherwise hold an ingestion attempt open indefinitely.
      deadline = setTimeout(() => req.destroy(new Error("deadline")), this.limits.timeoutMs);
      req.on("timeout", () => req.destroy(new Error("timeout")));
      // No error detail: a socket or TLS error message can carry the resolved address.
      req.on("error", () => finish({ kind: "failed", code: "website_unreachable", retryable: true }));
      req.end();
    });
  }
}
