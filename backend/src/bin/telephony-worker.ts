import "reflect-metadata";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { TelephonyWorkerModule } from "../telephony-worker.module.js";
import { TelephonyMaintenanceConsumer } from "../modules/telephony/telephony-maintenance.consumer.js";
import { env } from "../config/env.js";
import { sql } from "drizzle-orm";
import { Database } from "../common/db/database.js";
import { startWorkerHealthServer, type WorkerHealthServer } from "../common/health/worker-health-server.js";
import { installCrashOnlyHandlers } from "../common/process/crash-only.js";
import { sanitizeDiagnosticMessage } from "../common/security/diagnostics.js";

const UNREADY_AFTER_CONSECUTIVE_FAILURES = 3;

/**
 * The telephony maintenance worker.
 *
 * What it exists to guarantee is that nothing on a ringing call's path ever has to ask a
 * provider a question. Trunks, dispatch rules and carrier webhook records are converged here,
 * on this process's schedule, so the answering path can read one local row and decide.
 *
 * Safe to run several of. Every piece of work it does is claimed: provisioning through the
 * durable job engine's lease, binding reconciliation through `FOR UPDATE SKIP LOCKED`, and
 * admission expiry through a state-scoped update that at most one writer can win.
 */
export async function startTelephonyWorker(): Promise<{ stop: () => Promise<void>; healthPort: number | null }> {
  const logger = new Logger("TelephonyWorker");
  const context = await NestFactory.createApplicationContext(TelephonyWorkerModule, {
    logger: ["error", "warn", "log"],
  });

  const consumer = context.get(TelephonyMaintenanceConsumer);
  // Identifies the lease holder in `durable_jobs.worker_id`. The pid distinguishes several
  // workers on one host, which is what makes a stuck lease attributable to a real process.
  const workerId = `telephony-${hostname()}-${process.pid}`.slice(0, 128);
  consumer.start(workerId);

  const config = env();
  logger.log({
    event: "telephony_worker_started",
    component: "telephony_worker",
    workerId,
    inboundTransport: config.INBOUND_TELEPHONY_TRANSPORT,
    reconcileIntervalMs: config.TELEPHONY_SIP_RECONCILE_INTERVAL_MS,
  });

  // Ready means able to do the job NOW: the database answers, recent ticks are not all failing, and
  // shutdown has not begun (production readiness R8). A hung pool reads as not ready rather than as a
  // probe that never returns.
  const database = context.get(Database);
  let health: WorkerHealthServer | null = null;
  if (config.TELEPHONY_WORKER_HEALTH_PORT > 0) {
    health = await startWorkerHealthServer({
      host: config.TELEPHONY_WORKER_HEALTH_HOST,
      port: config.TELEPHONY_WORKER_HEALTH_PORT,
      ready: async () => {
        const snapshot = consumer.healthSnapshot();
        if (snapshot.stopped || snapshot.consecutiveFailures >= UNREADY_AFTER_CONSECUTIVE_FAILURES) return false;
        await database.db.execute(sql`SELECT 1`);
        return true;
      },
    });
  }

  const stop = async (): Promise<void> => {
    // Readiness drops the moment the consumer stops, then the probe port and the pool close -- in that
    // order, so nothing is closed underneath work still using it.
    consumer.stop();
    logger.log({ event: "telephony_worker_stopped", component: "telephony_worker", workerId });
    await health?.close();
    await context.close();
  };
  return { stop, healthPort: health?.port ?? null };
}

// Only when executed directly, so importing this module from a test does not start a worker.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Crash-only (production readiness R12): an unhandled failure logs one redacted line and exits 1.
  installCrashOnlyHandlers({ component: "telephony_worker" });
  let started: Awaited<ReturnType<typeof startTelephonyWorker>>;
  try {
    started = await startTelephonyWorker();
  } catch (error) {
    // A worker that cannot boot must exit non-zero and say why, so the orchestrator restarts it and an
    // operator can see the cause -- not hang half-initialised looking alive.
    new Logger("TelephonyWorker").error({
      event: "telephony_worker_boot_failed",
      component: "telephony_worker",
      errorName: error instanceof Error ? error.name : typeof error,
      errorMessage: sanitizeDiagnosticMessage(error instanceof Error ? error.message : error, {
        fallback: "telephony worker failed to start", limit: 300,
      }),
    });
    process.exit(1);
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      // In-flight work is not cancelled: its lease expires and another worker takes it. Every
      // operation here re-reads before it writes, so resuming mid-convergence is safe.
      void started.stop().then(() => process.exit(0));
    });
  }
}
