import { Agent as HttpsAgent, type RequestOptions } from "node:https";
import net, { isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import tls, { type TLSSocket } from "node:tls";
import { isForbiddenLiteralHost } from "./outbound-http.js";

const MAX_PROXY_RESPONSE_HEADER_BYTES = 16 * 1024;

export type StaticEgressConfiguration = {
  proxyUrl: URL;
  /** Public IPs/CIDRs operators can safely publish to customers for allowlisting. */
  advertisedPublicAddresses: string[];
};

/** Parse deployment-owned proxy routing; partial or private advertised configuration fails boot. */
export function parseStaticEgressConfiguration(input: {
  proxyUrl: string;
  advertisedPublicAddresses: string;
}): StaticEgressConfiguration | null {
  const proxyRaw = input.proxyUrl.trim();
  const addresses = input.advertisedPublicAddresses.split(",").map((value) => value.trim()).filter(Boolean);
  if (proxyRaw === "" && addresses.length === 0) return null;
  if (proxyRaw === "" || addresses.length === 0) throw new Error("Static egress requires both a proxy URL and advertised public addresses.");

  let proxyUrl: URL;
  try {
    proxyUrl = new URL(proxyRaw);
  } catch {
    throw new Error("Static egress proxy URL is invalid.");
  }
  if (
    !["http:", "https:"].includes(proxyUrl.protocol)
    || proxyUrl.hostname === ""
    || (proxyUrl.pathname !== "" && proxyUrl.pathname !== "/")
    || proxyUrl.search !== ""
    || proxyUrl.hash !== ""
  ) throw new Error("Static egress proxy URL must be an HTTP(S) origin without a path, query or fragment.");

  const unique = [...new Set(addresses)];
  for (const address of unique) {
    const [literal, prefix] = address.split("/");
    const family = isIP(literal!);
    const prefixNumber = prefix === undefined ? undefined : Number(prefix);
    if (
      family === 0
      || isForbiddenLiteralHost(literal!)
      || (prefixNumber !== undefined && (!Number.isInteger(prefixNumber) || prefixNumber < 0 || prefixNumber > (family === 4 ? 32 : 128)))
    ) throw new Error("Static egress advertised addresses must be public IP literals or CIDRs.");
  }
  return { proxyUrl, advertisedPublicAddresses: unique };
}

export type PinnedTlsTarget = {
  hostname: string;
  address: string;
  family: 4 | 6;
  port: number;
};

/**
 * An HTTPS Agent that reaches one already-validated, pinned destination through CONNECT.
 *
 * The proxy is deployment-owned and may be private; the destination never is. CONNECT receives
 * the exact public IP validated by the caller, while TLS still verifies the authored hostname
 * via SNI and the normal CA store. This closes DNS rebinding without weakening certificate
 * validation and makes selecting `static-egress` a real network route rather than a boolean.
 */
export class StaticEgressHttpsAgent extends HttpsAgent {
  constructor(
    private readonly route: StaticEgressConfiguration,
    private readonly target: PinnedTlsTarget,
    private readonly timeoutMs: number,
  ) {
    super({ keepAlive: false, maxSockets: 1 });
  }

  override createConnection(
    _options: RequestOptions,
    callback?: (error: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    // Node always supplies the callback when an agent creates sockets asynchronously; the type
    // marks it optional for the synchronous form this agent deliberately does not implement.
    if (!callback) throw new Error("static egress requires asynchronous socket creation");
    // Node's own agents call back with the error alone on failure, which the declared type
    // cannot express. Widening here keeps that contract instead of inventing a bogus socket.
    const settle = callback as (error: Error | null, stream?: Duplex) => void;
    void openProxyTunnel(this.route, this.target, this.timeoutMs)
      .then((socket) => settle(null, socket))
      .catch((error: Error) => settle(error));
    return undefined;
  }
}

async function openProxyTunnel(
  route: StaticEgressConfiguration,
  target: PinnedTlsTarget,
  timeoutMs: number,
): Promise<TLSSocket> {
  const proxyPort = route.proxyUrl.port
    ? Number(route.proxyUrl.port)
    : route.proxyUrl.protocol === "https:" ? 443 : 80;
  const socket: Socket | TLSSocket = route.proxyUrl.protocol === "https:"
    ? tls.connect({
        host: route.proxyUrl.hostname,
        port: proxyPort,
        servername: isIP(route.proxyUrl.hostname) ? undefined : route.proxyUrl.hostname,
      })
    : net.connect({ host: route.proxyUrl.hostname, port: proxyPort });

  const deadline = setTimeout(() => socket.destroy(new Error("static egress proxy deadline exceeded")), timeoutMs);
  try {
    await waitForConnection(socket, route.proxyUrl.protocol === "https:");
    const authority = target.family === 6 ? `[${target.address}]:${target.port}` : `${target.address}:${target.port}`;
    const headers = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      "Proxy-Connection: close",
    ];
    if (route.proxyUrl.username || route.proxyUrl.password) {
      const user = decodeURIComponent(route.proxyUrl.username);
      const password = decodeURIComponent(route.proxyUrl.password);
      headers.push(`Proxy-Authorization: Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`);
    }
    socket.write(`${headers.join("\r\n")}\r\n\r\n`);
    await readConnectResponse(socket);

    const secure = tls.connect({
      socket,
      servername: isIP(target.hostname) ? undefined : target.hostname,
      rejectUnauthorized: true,
    });
    await waitForConnection(secure, true);
    return secure;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    clearTimeout(deadline);
  }
}

function waitForConnection(socket: Socket | TLSSocket, secure: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const event = secure ? "secureConnect" : "connect";
    const cleanup = () => {
      socket.off(event, onConnect);
      socket.off("error", onError);
    };
    const onConnect = () => { cleanup(); resolve(); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    socket.once(event, onConnect);
    socket.once("error", onError);
  });
}

function readConnectResponse(socket: Socket | TLSSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEnd);
    };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const onEnd = () => { cleanup(); reject(new Error("static egress proxy closed the tunnel")); };
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > MAX_PROXY_RESPONSE_HEADER_BYTES) {
        cleanup();
        reject(new Error("static egress proxy response headers are too large"));
        return;
      }
      const boundary = buffered.indexOf("\r\n\r\n");
      if (boundary < 0) return;
      cleanup();
      const header = buffered.subarray(0, boundary).toString("latin1");
      const firstLine = header.split("\r\n", 1)[0] ?? "";
      if (!/^HTTP\/1\.[01] 200(?: |$)/.test(firstLine)) {
        reject(new Error("static egress proxy refused the tunnel"));
        return;
      }
      const remainder = buffered.subarray(boundary + 4);
      if (remainder.length > 0) socket.unshift(remainder);
      resolve();
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("end", onEnd);
  });
}
