import "reflect-metadata";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { sql } from "drizzle-orm";
import { StructuredOutputWorkerModule } from "../structured-output-worker.module.js";
import { Database } from "../common/db/database.js";
import { startWorkerHealthServer, type WorkerHealthServer } from "../common/health/worker-health-server.js";
import { installCrashOnlyHandlers } from "../common/process/crash-only.js";
import { sanitizeDiagnosticMessage } from "../common/security/diagnostics.js";
import { StructuredOutputWorkerConsumer } from "../modules/structured-outputs/structured-output-worker.consumer.js";
import { env } from "../config/env.js";

/**
 * The Structured Output worker.
 *
 * What it exists to guarantee: every Call that ends with an extraction plan produces exactly
 * one authoritative result per planned output, and nothing is lost if this process dies at any
 * point in between.
 *
 * Safe to run several of. Analyses and runs are claimed in SQL with hashed leases and a
 * database-authoritative clock, results are written by compare-and-swap against the lease, and
 * the automatic result is unique by index -- so two workers racing produce one result, and a
 * worker that vanishes mid-extraction costs a backoff rather than an answer.
 */
const UNREADY_AFTER_CONSECUTIVE_FAILURES = 3;

export async function startStructuredOutputWorker(): Promise<{ stop: () => Promise<void>; healthPort: number | null }> {
  const logger = new Logger("StructuredOutputWorker");
  const config = env();

  /**
   * Refuse to start when the deployment has not enabled analysis.
   *
   * A worker that claimed work a deployment did not ask for would start charging a provider
   * account on the strength of a stray process.
   */
  if (!config.STRUCTURED_OUTPUT_ANALYSIS_ENABLED) {
    throw new Error("STRUCTURED_OUTPUT_ANALYSIS_ENABLED must be true to run the structured output worker.");
  }

  const context = await NestFactory.createApplicationContext(StructuredOutputWorkerModule, {
    logger: ["error", "warn", "log"],
  });

  const consumer = context.get(StructuredOutputWorkerConsumer);
  // Identifies the holder of a lease. The pid distinguishes several workers on one host, which
  // is what makes a stuck run attributable to a real process rather than to "the worker".
  const workerId = `structured-output-${hostname()}-${process.pid}`.slice(0, 128);
  consumer.start(workerId);

  logger.log({
    event: "structured_output_worker_started",
    component: "structured_output_worker",
    workerId,
    pollIntervalMs: config.STRUCTURED_OUTPUT_WORKER_POLL_INTERVAL_MS,
    maxRunsPerTick: config.STRUCTURED_OUTPUT_WORKER_MAX_RUNS_PER_TICK,
    maxRunsPerOrgPerTick: config.STRUCTURED_OUTPUT_WORKER_MAX_RUNS_PER_ORG_PER_TICK,
    modelExecution: config.STRUCTURED_OUTPUT_MODEL_EXECUTION,
  });

  // Ready means able to do the job NOW: the database answers, recent ticks are not all failing,
  // and shutdown has not begun. A hung pool reads as not ready rather than as a probe that
  // never returns.
  const database = context.get(Database);
  let health: WorkerHealthServer | null = null;
  if (config.STRUCTURED_OUTPUT_WORKER_HEALTH_PORT > 0) {
    health = await startWorkerHealthServer({
      host: config.STRUCTURED_OUTPUT_WORKER_HEALTH_HOST,
      port: config.STRUCTURED_OUTPUT_WORKER_HEALTH_PORT,
      ready: async () => {
        const snapshot = consumer.healthSnapshot();
        if (snapshot.stopped || snapshot.consecutiveFailures >= UNREADY_AFTER_CONSECUTIVE_FAILURES) return false;
        await database.db.execute(sql`SELECT 1`);
        return true;
      },
    });
  }

  const stop = async (): Promise<void> => {
    // Readiness drops first, then the tick in progress drains, then the probe port and the pool
    // close -- in that order, so nothing is closed underneath work still using it.
    const { drained } = await consumer.stop();
    logger.log({ event: "structured_output_worker_stopped", component: "structured_output_worker", workerId, drained });
    await health?.close();
    await context.close();
  };
  return { stop, healthPort: health?.port ?? null };
}

// Only when executed directly, so importing this module from a test does not start a worker.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Crash-only (production readiness R12): an unhandled failure logs one redacted line and exits 1.
  installCrashOnlyHandlers({ component: "structured_output_worker" });
  let started: Awaited<ReturnType<typeof startStructuredOutputWorker>>;
  try {
    started = await startStructuredOutputWorker();
  } catch (error) {
    // A worker that cannot boot must exit non-zero and say why, so the orchestrator restarts it
    // and an operator can see the cause -- not hang half-initialised looking alive.
    new Logger("StructuredOutputWorker").error({
      event: "structured_output_worker_boot_failed",
      component: "structured_output_worker",
      errorName: error instanceof Error ? error.name : typeof error,
      errorMessage: sanitizeDiagnosticMessage(error instanceof Error ? error.message : error, {
        fallback: "structured output worker failed to start", limit: 300,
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
      void started.stop().then(() => process.exit(0), () => process.exit(1));
    });
  }
}
