import "reflect-metadata";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { TelephonyWorkerModule } from "../telephony-worker.module.js";
import { TelephonyMaintenanceConsumer } from "../modules/telephony/telephony-maintenance.consumer.js";
import { env } from "../config/env.js";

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
export async function startTelephonyWorker(): Promise<{ stop: () => Promise<void> }> {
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

  const stop = async (): Promise<void> => {
    consumer.stop();
    await context.close();
  };
  return { stop };
}

// Only when executed directly, so importing this module from a test does not start a worker.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const started = await startTelephonyWorker();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      // In-flight work is not cancelled: its lease expires and another worker takes it. Every
      // operation here re-reads before it writes, so resuming mid-convergence is safe.
      void started.stop().then(() => process.exit(0));
    });
  }
}
