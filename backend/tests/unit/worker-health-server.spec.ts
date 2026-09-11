import { afterEach, describe, expect, it } from "vitest";
import { startWorkerHealthServer, type WorkerHealthServer } from "../../src/common/health/worker-health-server.js";

let server: WorkerHealthServer | null = null;
afterEach(async () => { await server?.close(); server = null; });

async function probe(path: string, method = "GET") {
  const response = await fetch(`http://127.0.0.1:${server!.port}${path}`, { method });
  return { status: response.status, body: method === "HEAD" ? "" : await response.text() };
}

describe("worker health server", () => {
  it("answers liveness without consulting readiness", async () => {
    let asked = 0;
    server = await startWorkerHealthServer({ host: "127.0.0.1", port: 0, ready: async () => { asked += 1; return false; } });
    // Alive and not ready are different claims: a worker that lost its database is still a
    // process that should NOT be restarted into a crash loop for it.
    expect(await probe("/livez")).toEqual({ status: 200, body: '{"status":"ok"}' });
    expect(asked).toBe(0);
  });

  it("reports ready and not ready from the check", async () => {
    let ready = true;
    server = await startWorkerHealthServer({ host: "127.0.0.1", port: 0, ready: async () => ready });
    expect(await probe("/readyz")).toEqual({ status: 200, body: '{"status":"ready"}' });
    ready = false;
    expect(await probe("/readyz")).toEqual({ status: 503, body: '{"status":"not_ready"}' });
  });

  it("treats a failing dependency as not ready, and says nothing about it", async () => {
    server = await startWorkerHealthServer({
      host: "127.0.0.1", port: 0,
      ready: async () => { throw new Error("connect ECONNREFUSED postgres://acalys:secret@db:5432/acalys"); },
    });
    const response = await probe("/readyz");
    expect(response.status).toBe(503);
    // The probe port is reachable from the pod network; an error string is a connection string.
    expect(response.body).toBe('{"status":"not_ready"}');
  });

  it("bounds a readiness check that never returns", async () => {
    server = await startWorkerHealthServer({
      host: "127.0.0.1", port: 0, readyTimeoutMs: 50,
      ready: () => new Promise<boolean>(() => { /* never settles */ }),
    });
    const started = Date.now();
    expect((await probe("/readyz")).status).toBe(503);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("serves nothing else", async () => {
    server = await startWorkerHealthServer({ host: "127.0.0.1", port: 0, ready: async () => true });
    expect((await probe("/metrics")).status).toBe(404);
    expect((await probe("/livez", "POST")).status).toBe(405);
    expect((await probe("/readyz", "HEAD")).status).toBe(200);
  });
});
