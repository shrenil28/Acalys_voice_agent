import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { recreateTestDatabase } from "../helpers/integration-app.js";

/**
 * Production readiness R8: the telephony and files workers had no health probe, so an orchestrator could
 * only see "the process exists" -- which a worker that has lost its database also shows, indefinitely.
 *
 * Each worker is booted as it runs in a deployment, against the migrated test database, with a probe port
 * configured. `env()` caches the configuration on first read, so the ports are set before any module loads.
 */

const ports = vi.hoisted(() => {
  const telephony = 47_831;
  const files = 47_832;
  process.env.TELEPHONY_WORKER_HEALTH_PORT = String(telephony);
  process.env.TELEPHONY_WORKER_HEALTH_HOST = "127.0.0.1";
  process.env.FILES_WORKER_HEALTH_PORT = String(files);
  process.env.FILES_WORKER_HEALTH_HOST = "127.0.0.1";
  return { telephony, files };
});

async function probe(port: number, path: string): Promise<{ status: number; body: string } | "refused"> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: response.status, body: await response.text() };
  } catch {
    return "refused";
  }
}

beforeAll(async () => {
  await recreateTestDatabase();
}, 120_000);

describe.sequential.each([
  ["telephony", async () => (await import("../../src/bin/telephony-worker.js")).startTelephonyWorker(), () => ports.telephony],
  ["files", async () => (await import("../../src/bin/files-worker.js")).startFilesWorker(), () => ports.files],
] as const)("the %s worker's probes", (_name, start, port) => {
  let started: { stop: () => Promise<void>; healthPort: number | null } | null = null;

  afterAll(async () => { await started?.stop(); });

  it("serves liveness and readiness on its configured port once booted", async () => {
    expect(await probe(port(), "/livez"), "port must be free before the worker boots").toBe("refused");
    started = await start();
    expect(started.healthPort).toBe(port());

    expect(await probe(port(), "/livez")).toEqual({ status: 200, body: '{"status":"ok"}' });
    // The database answers and nothing has failed yet.
    expect(await probe(port(), "/readyz")).toEqual({ status: 200, body: '{"status":"ready"}' });
  }, 60_000);

  it("closes its probe port when it stops, so an orchestrator sees it go", async () => {
    await started!.stop();
    started = null;
    expect(await probe(port(), "/livez")).toBe("refused");
  });
});
