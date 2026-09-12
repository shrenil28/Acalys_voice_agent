import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Liveness and readiness for a process that serves no traffic.
 *
 * A worker has nothing for an orchestrator to send requests to, so without this the only signal
 * it gives is "the process exists" -- which a worker that has lost its database also gives,
 * indefinitely, while doing nothing.
 *
 * The two probes deliberately mean different things:
 *
 * - `/livez` is "the process answers". Nothing else. A worker tick can legitimately run for a long
 *   time (a batch of blocking customer calls, each with its own timeout), and a liveness check
 *   keyed on tick duration would restart a healthy worker in the middle of its work.
 * - `/readyz` is "this worker can do its job right now": whatever the caller's `ready` check
 *   decides, typically a bounded database ping plus the recent tick history.
 *
 * Bodies carry a status word and nothing else. A probe port is reachable by anything on the
 * pod network, so it answers no question an operator's log would not.
 */
export type WorkerHealthServer = {
  readonly port: number;
  close(): Promise<void>;
};

export async function startWorkerHealthServer(options: {
  host: string;
  /** 0 picks a free port, which is what tests want. */
  port: number;
  /** Must settle quickly; it is bounded here as well, so a hung dependency reads as not ready. */
  ready: () => Promise<boolean>;
  readyTimeoutMs?: number;
}): Promise<WorkerHealthServer> {
  const readyTimeoutMs = options.readyTimeoutMs ?? 2_000;
  const server: Server = createServer((request, response) => {
    const path = (request.url ?? "").split("?", 1)[0];
    const reply = (status: number, word: string) => {
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ status: word }));
    };
    if (request.method !== "GET" && request.method !== "HEAD") return reply(405, "method_not_allowed");
    if (path === "/livez") return reply(200, "ok");
    if (path !== "/readyz") return reply(404, "not_found");

    let timeout: NodeJS.Timeout | undefined;
    void Promise.race([
      options.ready().catch(() => false),
      new Promise<boolean>((resolve) => { timeout = setTimeout(() => resolve(false), readyTimeoutMs); }),
    ]).then((ready) => {
      if (timeout) clearTimeout(timeout);
      reply(ready ? 200 : 503, ready ? "ready" : "not_ready");
    });
  });
  // A probe that cannot finish in this long has failed; an idle connection holds a socket open.
  server.requestTimeout = readyTimeoutMs + 1_000;
  server.keepAliveTimeout = 1_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
