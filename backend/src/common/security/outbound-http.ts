import { isIP } from "node:net";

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
    return (first >= 0xfc00 && first <= 0xfdff) // unique-local
      || (first >= 0xfe80 && first <= 0xfebf)   // link-local
      || (first >= 0xff00 && first <= 0xffff)   // multicast
      || (first === 0x2001 && second === 0x0db8) // documentation
      || (first === 0x0100 && second === 0);     // discard-only 100::/64
  }

  return false;
}

export function isPublicHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && url.username === ""
      && url.password === ""
      && url.hash === ""
      && url.hostname.length > 0
      && !isForbiddenLiteralHost(url.hostname);
  } catch {
    return false;
  }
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