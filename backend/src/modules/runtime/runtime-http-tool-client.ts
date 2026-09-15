import { request as httpsRequest } from "node:https";
import { resolvePublicHttpsAddresses, isSafeHttpFieldName, isSafeHttpFieldValue } from "../../common/security/outbound-http.js";
import { StaticEgressHttpsAgent, type StaticEgressConfiguration } from "../../common/security/static-egress.js";

/**
 * How much of a tool response the runtime will read.
 *
 * A tool result is fed straight back into a model context, so an endpoint returning a large
 * body is both a memory problem and a token-cost problem. The cap is enforced while reading
 * rather than after, so a hostile endpoint cannot stream gigabytes before being cut off.
 */
export const MAX_TOOL_RESPONSE_BYTES = 64 * 1024;
export const MAX_TOOL_REQUEST_BYTES = 256 * 1024;
export const MAX_TOOL_REQUEST_URL_BYTES = 16 * 1024;
export const MAX_TOOL_REQUEST_HEADER_BYTES = 32 * 1024;

/** Hard ceiling regardless of the Tool's configured timeout, so one call cannot hold a turn. */
export const MAX_TOOL_TIMEOUT_MS = 60_000;

/**
 * The ceiling for an async Tool's dispatch, which no caller waits on. Only the tool-execution
 * worker asks for more than `MAX_TOOL_TIMEOUT_MS`, and never for more than this.
 */
export const MAX_ASYNC_TOOL_TIMEOUT_MS = 300_000;

export type RuntimeHttpToolRequest = {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  /**
   * The ceiling `timeoutMs` is held to. Defaults to `MAX_TOOL_TIMEOUT_MS`; an async dispatch may
   * raise it, never beyond `MAX_ASYNC_TOOL_TIMEOUT_MS`.
   */
  maxTimeoutMs?: number;
  /** Refuses unless the deployment has asserted fixed outbound egress. */
  requireStaticEgress?: boolean;
};

export type RuntimeHttpToolResult =
  | { outcome: "ok"; statusCode: number; body: string; truncated: boolean }
  | {
      outcome: "error";
      reason: string;
      timedOut?: true;
      /**
       * The request provably never reached the server: the failure happened before a TLS connection
       * was established (DNS, connect or handshake). Absent means it may have been sent, so a retry
       * could act twice. Decided from connection state, never inferred from an error message.
       */
      notSent?: true;
    };

export interface RuntimeHttpToolClient {
  send(input: RuntimeHttpToolRequest): Promise<RuntimeHttpToolResult>;
}

/**
 * Executes one Tool HTTP call.
 *
 * Every outbound property is decided here rather than by the Tool's configuration: the URL is
 * re-resolved and the TCP connection pinned to the validated address (closing DNS rebinding),
 * redirects are never followed, the response is size-capped while streaming, and the deadline
 * is wall-clock rather than Node's inactivity timeout -- a peer trickling bytes must not be
 * able to hold a caller's turn open indefinitely.
 *
 * Failures are returned, never thrown: a tool that cannot be reached is something the model
 * should hear about and talk around, not something that drops a live call.
 */
export class PinnedHttpToolClient implements RuntimeHttpToolClient {
  constructor(private readonly staticEgress: StaticEgressConfiguration | null = null) {}

  async send(input: RuntimeHttpToolRequest): Promise<RuntimeHttpToolResult> {
    if (input.requireStaticEgress && !this.staticEgress) {
      return { outcome: "error", reason: "static egress is unavailable in this runtime deployment" };
    }
    let headerBytes = 0;
    for (const [name, value] of Object.entries(input.headers)) {
      // Header injection would let a customer-authored Tool forge additional request lines.
      if (!isSafeHttpFieldName(name) || !isSafeHttpFieldValue(value)) {
        return { outcome: "error", reason: "tool request headers are not well formed" };
      }
      headerBytes += Buffer.byteLength(name, "utf8") + Buffer.byteLength(value, "utf8") + 4;
    }
    if (
      Buffer.byteLength(input.url, "utf8") > MAX_TOOL_REQUEST_URL_BYTES
      || headerBytes > MAX_TOOL_REQUEST_HEADER_BYTES
      || (input.body !== undefined && Buffer.byteLength(input.body, "utf8") > MAX_TOOL_REQUEST_BYTES)
    ) {
      return { outcome: "error", reason: "tool request exceeds runtime size limits" };
    }

    let resolved;
    try {
      resolved = await resolvePublicHttpsAddresses(input.url);
    } catch (error) {
      // Resolution happens before any connection exists, so nothing was sent.
      return { outcome: "error", reason: `unsafe destination: ${(error as Error).message}`, notSent: true };
    }

    const url = new URL(input.url);
    const pinned = resolved.records[0]!;
    const ceilingMs = Math.min(Math.max(input.maxTimeoutMs ?? MAX_TOOL_TIMEOUT_MS, 1), MAX_ASYNC_TOOL_TIMEOUT_MS);
    const timeoutMs = Math.min(Math.max(input.timeoutMs, 1), ceilingMs);
    const payload = input.body === undefined ? undefined : Buffer.from(input.body, "utf8");
    const staticAgent = input.requireStaticEgress
      ? new StaticEgressHttpsAgent(this.staticEgress!, {
          hostname: resolved.hostname,
          address: pinned.address,
          family: pinned.family,
          port: url.port ? Number(url.port) : 443,
        }, timeoutMs)
      : null;

    return new Promise<RuntimeHttpToolResult>((resolve) => {
      let settled = false;
      let deadline: NodeJS.Timeout | undefined;
      // Set by the deadline or inactivity timer, so a spent budget is reported as such rather than
      // inferred from an error name that also describes a refused connection.
      let timedOut = false;
      // Whether a TLS connection to the server was established, after which the request may have been
      // written. A reused keep-alive socket is already connected when it is assigned.
      let connected = false;
      const finish = (result: RuntimeHttpToolResult): void => {
        if (settled) return;
        settled = true;
        if (deadline) clearTimeout(deadline);
        staticAgent?.destroy();
        resolve(result);
      };

      const req = httpsRequest({
        hostname: resolved.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: input.method,
        // Pin the connection to the address validated a moment ago. A fresh lookup here -- the
        // default -- could resolve somewhere else entirely between check and connect.
        ...(staticAgent
          ? { agent: staticAgent }
          : {
              lookup: (
                _hostname: string,
                _options: unknown,
                callback: (error: null, address: string, family: 4 | 6) => void,
              ) => { callback(null, pinned.address, pinned.family); },
            }),
        headers: {
          ...input.headers,
          ...(payload ? { "content-length": payload.length } : {}),
        },
        timeout: timeoutMs,
      }, (res) => {
        const status = res.statusCode ?? 0;
        // Redirects are never followed: the destination would not have passed the checks above.
        if (status >= 300 && status < 400) {
          res.destroy();
          finish({ outcome: "error", reason: `redirect response ${status} is not followed` });
          return;
        }

        void collectBoundedBody(res, MAX_TOOL_RESPONSE_BYTES)
          .then((collected) => finish({ outcome: "ok", statusCode: status, body: collected.body, truncated: collected.truncated }))
          .catch((error: Error) => finish({ outcome: "error", reason: `response error (${error.name || "Error"})` }));
      });

      // Node's `timeout` is an inactivity timeout, not a wall clock. Without this a peer can
      // dribble one byte at a time and hold the caller's turn open indefinitely.
      req.on("socket", (socket) => {
        const tls = socket as typeof socket & { connecting?: boolean; encrypted?: boolean };
        if (!tls.connecting && socket.readyState === "open") {
          connected = true;
          return;
        }
        socket.once("secureConnect", () => { connected = true; });
      });
      deadline = setTimeout(() => {
        timedOut = true;
        req.destroy(new Error("tool call deadline exceeded"));
      }, timeoutMs);
      req.on("timeout", () => {
        timedOut = true;
        req.destroy(new Error("tool call timed out"));
      });
      // The reason is deliberately the error NAME only: a transport error message can carry
      // the resolved address or other detail that has no business reaching a model context.
      req.on("error", (error) => finish({
        outcome: "error",
        reason: `transport error (${error.name || "Error"})`,
        ...(timedOut ? { timedOut: true as const } : {}),
        ...(connected ? {} : { notSent: true as const }),
      }));
      if (payload) req.write(payload);
      req.end();
    });
  }
}

/**
 * Reads a response body up to `maxBytes`, stopping the stream the moment the cap is reached.
 *
 * Separated from the request so the cap can be proven against a stream, and stopping rather
 * than draining matters: a hostile endpoint declaring no length can otherwise stream forever
 * while the caller waits, and "read it all, then truncate" would already have paid the memory.
 */
export async function collectBoundedBody(
  stream: NodeJS.ReadableStream & { destroy?: (error?: Error) => void },
  maxBytes: number,
): Promise<{ body: string; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;

    const settle = (truncated: boolean): void => {
      if (done) return;
      done = true;
      resolve({ body: Buffer.concat(chunks).toString("utf8"), truncated });
    };

    stream.on("data", (chunk: Buffer | string) => {
      if (done) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      const remaining = maxBytes - size;
      if (buffer.length >= remaining) {
        chunks.push(buffer.subarray(0, remaining));
        size = maxBytes;
        stream.destroy?.();
        settle(true);
        return;
      }
      chunks.push(buffer);
      size += buffer.length;
    });
    stream.on("end", () => settle(false));
    stream.on("error", (error: Error) => {
      if (done) return;
      done = true;
      reject(error);
    });
  });
}
