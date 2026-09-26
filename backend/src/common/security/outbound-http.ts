import dns from "node:dns";
import { isIP, type LookupFunction } from "node:net";

/**
 * A `lookup` for `http(s).request` that answers with the one address already validated, so the
 * connection goes exactly where the public-destination check looked -- never to whatever a
 * second DNS query returns a moment later (rebinding).
 *
 * Both callback forms are answered. Since Node 20, `net.connect` asks with `{ all: true }`
 * (happy-eyeballs `autoSelectFamily`) and then requires an ARRAY of addresses; answering that
 * with the single-address form fails every connection with ERR_INVALID_IP_ADDRESS before a byte
 * is sent. The array still holds only the pinned address.
 */
export function pinnedLookup(address: string, family: 4 | 6): LookupFunction {
  return (_hostname, options, callback) => {
    if (typeof options === "object" && options !== null && options.all) {
      (callback as unknown as (error: null, addresses: Array<{ address: string; family: 4 | 6 }>) => void)(
        null, [{ address, family }],
      );
      return;
    }
    callback(null, address, family);
  };
}

/** RFC 9110 `token`, used for HTTP field names. */
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Blocks literal hosts that are not globally routable application destinations.
 * This is only the cheap/store-time layer. The executor MUST resolve DNS itself and re-check
 * every returned address immediately before connecting, including every redirect target.
 */
export function isForbiddenLiteralHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;

  const ipType = isIP(host);
  if (ipType === 4) {
    const octets = host.split(".").map(Number);
    const [a, b, c] = octets;
    if (a === undefined || b === undefined || c === undefined) return true;

    return a === 0                       // this network
      || a === 10                       // RFC1918
      || a === 127                      // loopback
      || (a === 100 && b >= 64 && b <= 127) // carrier-grade NAT
      || (a === 169 && b === 254)       // link-local
      || (a === 172 && b >= 16 && b <= 31) // RFC1918
      || (a === 192 && b === 0 && c === 0) // IETF protocol assignments
      || (a === 192 && b === 0 && c === 2) // TEST-NET-1
      || (a === 192 && b === 88 && c === 99) // deprecated 6to4 relay anycast
      || (a === 192 && b === 168)       // RFC1918
      || (a === 198 && (b === 18 || b === 19)) // benchmark
      || (a === 198 && b === 51 && c === 100) // TEST-NET-2
      || (a === 203 && b === 0 && c === 113) // TEST-NET-3
      || a >= 224;                      // multicast/reserved/broadcast
  }

  if (ipType === 6) {
    if (host === "::" || host === "::1" || host.startsWith("::ffff:")) return true;
    const segments = host.split(":");
    const first = Number.parseInt(segments[0] || "0", 16);
    const second = Number.parseInt(segments[1] || "0", 16);
    const third = Number.parseInt(segments[2] || "0", 16);
    // Fail closed to globally-routable unicast space (2000::/3), then reject
    // special-purpose ranges that live inside it. This deliberately prefers a
    // false negative over letting an unusual transition/tunnel address reach
    // internal infrastructure.
    if (first < 0x2000 || first > 0x3fff) return true;
    return (first === 0x2001 && second <= 0x01ff) // IANA IPv6 special-purpose 2001::/23
      || (first === 0x2001 && second === 0x0002 && third === 0x0000) // explicit benchmark guard (covered by /23)
      || (first === 0x2001 && second === 0x0db8) // documentation
      || first === 0x2002 // 6to4 transition space
      || (first === 0x3fff && second <= 0x0fff); // documentation 3fff::/20
  }

  return false;
}

/**
 * Which schemes a destination may use.
 *
 * A PARAMETER rather than an environment read, so this module stays a pure security primitive
 * that can be reasoned about and tested without a deployment. The caller decides the policy and
 * therefore has to state it at the call site, which is where a reader looks to find out whether
 * plaintext is possible.
 */
export type OutboundSchemePolicy = "https-only" | "https-or-http";

function isPublicUrlWithPolicy(value: string, policy: OutboundSchemePolicy): boolean {
  try {
    const url = new URL(value);
    const schemeAllowed = url.protocol === "https:"
      || (policy === "https-or-http" && url.protocol === "http:");
    return schemeAllowed
      && url.username === ""
      && url.password === ""
      && url.hash === ""
      && url.hostname.length > 0
      && (url.port === "" || Number(url.port) > 0)
      && !isForbiddenLiteralHost(url.hostname);
  } catch {
    return false;
  }
}

/**
 * The store-time check for a destination that may be plaintext.
 *
 * Used only by the website crawler, whose policy is HTTPS-only in production and `http`
 * elsewhere so a deterministic local fixture server can be plain HTTP without loosening
 * anything real. Every other outbound path uses `isPublicHttpsUrl` and cannot reach plaintext
 * at all.
 */
export function isPublicWebUrl(value: string, policy: OutboundSchemePolicy): boolean {
  return isPublicUrlWithPolicy(value, policy);
}

/**
 * The connect-time layer for a destination that may be plaintext.
 *
 * Identical to `resolvePublicHttpsAddresses` in every respect except the permitted scheme: DNS
 * is re-resolved, every returned address must be a public destination, and the caller pins the
 * connection to what came back. Relaxing the scheme does not relax any of that.
 */
export async function resolvePublicWebAddresses(
  value: string,
  policy: OutboundSchemePolicy,
): Promise<ResolvedPublicHttpsUrl> {
  if (!isPublicWebUrl(value, policy)) throw new Error("URL failed the store-time public-destination check.");
  const hostname = new URL(value).hostname.replace(/^\[|\]$/g, "");
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  if (records.length === 0) throw new Error("DNS resolution returned no addresses.");
  for (const record of records) {
    if (isForbiddenLiteralHost(record.address)) {
      throw new Error(`Resolved address ${record.address} is not a public destination.`);
    }
  }
  return { hostname, records: records.map((record) => ({ address: record.address, family: record.family as 4 | 6 })) };
}

export function isPublicHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && url.username === ""
      && url.password === ""
      && url.hash === ""
      && url.hostname.length > 0
      && (url.port === "" || Number(url.port) > 0)
      && !isForbiddenLiteralHost(url.hostname);
  } catch {
    return false;
  }
}

/**
 * The delivery-time layer the module docstring above requires: re-resolves DNS and rejects any
 * address that is not a public destination, immediately before connecting. Returns the resolved
 * addresses so the caller can pin the actual connection to them (via a custom `lookup`), closing
 * the DNS-rebinding gap where a hostname resolves safely here but differently a moment later.
 */
export type ResolvedPublicHttpsUrl = {
  hostname: string;
  records: Array<{ address: string; family: 4 | 6 }>;
};

export async function resolvePublicHttpsAddresses(value: string): Promise<ResolvedPublicHttpsUrl> {
  if (!isPublicHttpsUrl(value)) throw new Error("URL failed the store-time public-HTTPS check.");
  const hostname = new URL(value).hostname.replace(/^\[|\]$/g, "");
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  if (records.length === 0) throw new Error("DNS resolution returned no addresses.");
  for (const record of records) {
    if (isForbiddenLiteralHost(record.address)) {
      throw new Error(`Resolved address ${record.address} is not a public destination.`);
    }
  }
  return { hostname, records: records.map((record) => ({ address: record.address, family: record.family as 4 | 6 })) };
}

export function isSafeHttpFieldName(value: string): boolean {
  return value.length > 0 && value.length <= 512 && HTTP_TOKEN.test(value);
}

export function isSafeHttpFieldValue(value: string): boolean {
  // CR/LF is enough for response/request splitting; NUL is rejected because many native HTTP
  // stacks terminate or mishandle it even if a JS client appears to preserve the string.
  if (value.length > 16_000) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0 || code === 10 || code === 13) return false;
  }
  return true;
}