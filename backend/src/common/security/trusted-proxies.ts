import { isIP } from "node:net";

/**
 * Which reverse proxies Fastify may believe about `X-Forwarded-*`.
 *
 * Address-validated, never a hop count. Fastify 5.12.1 (GHSA-3m5p-2c4r-xxw2) disabled the numeric
 * `trustProxy` form at runtime, because a hop-count predicate never inspects the connecting address:
 * a client that reaches the origin directly could supply enough forwarded hops and have them
 * believed. The replacement has to name the proxies, so the socket peer itself is checked.
 *
 * Accepts IPv4/IPv6 addresses, CIDR ranges, and proxy-addr's named ranges. Refuses a /0 prefix,
 * which trusts every address and is `trustProxy: true` under another name.
 */
const NAMED_RANGES = new Set(["loopback", "linklocal", "uniquelocal"]);

export function parseTrustedProxies(raw: string): string[] {
  const entries = raw.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  for (const entry of entries) {
    if (NAMED_RANGES.has(entry)) continue;
    const [address, prefix, extra] = entry.split("/");
    const family = isIP(address ?? "");
    if (extra !== undefined || family === 0) {
      throw new Error(`"${entry}" is not an IP address, CIDR range, or one of ${[...NAMED_RANGES].join(", ")}.`);
    }
    if (prefix === undefined) continue;
    const max = family === 4 ? 32 : 128;
    if (!/^\d{1,3}$/.test(prefix) || Number(prefix) > max) {
      throw new Error(`"${entry}" has an invalid prefix length; IPv${family} allows 1-${max}.`);
    }
    if (Number(prefix) === 0) {
      throw new Error(`"${entry}" trusts every address, which lets any client spoof X-Forwarded-*. Name the proxies instead.`);
    }
  }
  return entries;
}

/** The value handed to Fastify: the named proxies, or `false` so nothing forwarded is believed. */
export function trustProxyOption(raw: string): string[] | false {
  const proxies = parseTrustedProxies(raw);
  return proxies.length > 0 ? proxies : false;
}
