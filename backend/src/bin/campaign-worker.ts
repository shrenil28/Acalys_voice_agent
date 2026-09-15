import "reflect-metadata";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { sql } from "drizzle-orm";
import { CampaignWorkerModule } from "../campaign-worker.module.js";
import { Database } from "../common/db/database.js";
import { startWorkerHealthServer, type WorkerHealthServer } from "../common/health/worker-health-server.js";
import { installCrashOnlyHandlers } from "../common/process/crash-only.js";
import { sanitizeDiagnosticMessage } from "../common/security/diagnostics.js";
import { CampaignWorkerConsumer } from "../modules/campaigns/campaign-worker.consumer.js";
import { env } from "../config/env.js";

/**
 * The Campaign worker.
 *
 * What it exists to guarantee is that a Campaign Contact becomes exactly one ordinary Acalys
 * Call, only when it is actually eligible to dial, and that nothing is lost if this process
 * dies at any point in between.
 *
 * Safe to run several of. Every piece of work it does is claimed in SQL: campaigns and
 * contacts through `FOR UPDATE SKIP LOCKED`, capacity slots through a partial unique index,
 * lifecycle transitions through state-scoped updates that at most one writer can win. Nothing
 * here relies on there being exactly one instance, and nothing relies on this process's clock.
 */
/** Ticks failing in a row before the worker stops reporting ready. One is noise; three is a pattern. */
const UNREADY_AFTER_CONSECUTIVE_FAILURES = 3;

export async function startCampaignWorker(): Promise<{ stop: () => Promise<void>; healthPort: number | null }> {
  const logger = new Logger("CampaignWorker");
  const context = await NestFactory.createApplicationContext(CampaignWorkerModule, {
    logger: ["error", "warn", "log"],
  });

  const consumer = context.get(CampaignWorkerConsumer);
  // Identifies the holder of a capacity slot and a delivery lease. The pid distinguishes
  // several workers on one host, which is what makes a stuck slot attributable to a real
  // process rather than to "the campaign worker".
  const workerId = `campaign-${hostname()}-${process.pid}`.slice(0, 128);
  consumer.start(workerId);

  const config = env();
  logger.log({
    event: "campaign_worker_started",
    component: "campaign_worker",
    workerId,
    pollIntervalMs: config.CAMPAIGN_WORKER_POLL_INTERVAL_MS,
    maxCampaignsPerTick: config.CAMPAIGN_WORKER_MAX_CAMPAIGNS_PER_TICK,
  });

  // Ready means able to do the job NOW: the database answers, the recent ticks are not all
  // failing, and shutdown has not begun. The ping is bounded by the server; a hung pool reads
  // as not ready rather than as a probe that never returns.
  const database = context.get(Database);
  let health: WorkerHealthServer | null = null;
  if (config.CAMPAIGN_WORKER_HEALTH_PORT > 0) {
    health = await startWorkerHealthServer({
      host: config.CAMPAIGN_WORKER_HEALTH_HOST,
      port: config.CAMPAIGN_WORKER_HEALTH_PORT,
      ready: async () => {
        const snapshot = consumer.healthSnapshot();
        if (snapshot.stopped || snapshot.consecutiveFailures >= UNREADY_AFTER_CONSECUTIVE_FAILURES) return false;
        await database.db.execute(sql`SELECT 1`);
        return true;
      },
    });
  }

  const stop = async (): Promise<void> => {
    // Readiness drops the moment this starts (the consumer reports stopped), then the tick in
    // progress drains, then the probe port and the pool close -- in that order, so nothing
    // is ever closed underneath work that is still using it.
    const { drained } = await consumer.stop();
    logger.log({ event: "campaign_worker_stopped", component: "campaign_worker", workerId, drained });
    await health?.close();
    await context.close();
  };
  return { stop, healthPort: health?.port ?? null };
}

// Only when executed directly, so importing this module from a test does not start a worker.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Crash-only (production readiness R12): an unhandled failure logs one redacted line and exits 1.
  installCrashOnlyHandlers({ component: "campaign_worker" });
  let started: Awaited<ReturnType<typeof startCampaignWorker>>;
  try {
    started = await startCampaignWorker();
  } catch (error) {
    // A worker that cannot boot must exit non-zero and say why, so the orchestrator restarts it
    // and an operator can see the cause -- not hang half-initialised looking alive.
    new Logger("CampaignWorker").error({
      event: "campaign_worker_boot_failed",
      component: "campaign_worker",
      errorName: error instanceof Error ? error.name : typeof error,
      errorMessage: sanitizeDiagnosticMessage(error instanceof Error ? error.message : error, {
        fallback: "campaign worker failed to start", limit: 300,
      }),
    });
    process.exit(1);
  }
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      // A second signal means the operator will not wait for the drain.
      if (stopping) process.exit(1);
      stopping = true;
      // The tick in progress drains, bounded by CAMPAIGN_WORKER_SHUTDOWN_GRACE_MS. Nothing
      // depends on it finishing: an unfinished claim is a lease another worker recovers, and
      // every operation re-reads before it writes.
      void started.stop().then(() => process.exit(0), () => process.exit(1));
    });
  }
}
