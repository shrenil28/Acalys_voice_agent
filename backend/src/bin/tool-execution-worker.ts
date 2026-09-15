import "reflect-metadata";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { sql } from "drizzle-orm";
import { Database } from "../common/db/database.js";
import { startWorkerHealthServer, type WorkerHealthServer } from "../common/health/worker-health-server.js";
import { installCrashOnlyHandlers } from "../common/process/crash-only.js";
import { sanitizeDiagnosticMessage } from "../common/security/diagnostics.js";
import { env } from "../config/env.js";
import { ToolExecutionWorkerConsumer } from "../modules/runtime/tool-execution-worker.consumer.js";
import { ToolExecutionWorkerModule } from "../tool-execution-worker.module.js";

/**
 * The tool-execution worker.
 *
 * What it exists to guarantee: once the model was told an async Function Tool was accepted, that
 * execution is carried out -- within its budget, exactly once -- whether or not the Call that
 * accepted it is still live, and whether or not this process survives.
 *
 * Safe to run several of. Executions are claimed in SQL with hashed leases and a database-authoritative
 * clock, and every transition is a compare-and-swap on the lease.
 */
const UNREADY_AFTER_CONSECUTIVE_FAILURES = 3;

export async function startToolExecutionWorker(): Promise<{ stop: () => Promise<void>; healthPort: number | null }> {
  const logger = new Logger("ToolExecutionWorker");
  const config = env();
  const context = await NestFactory.createApplicationContext(ToolExecutionWorkerModule, {
    logger: ["error", "warn", "log"],
  });

  const consumer = context.get(ToolExecutionWorkerConsumer);
  // Identifies the holder of a lease; the pid distinguishes several workers on one host.
  const workerId = `tool-execution-${hostname()}-${process.pid}`.slice(0, 128);
  consumer.start(workerId);
  logger.log({
    event: "tool_execution_worker_started",
    component: "tool_execution_worker",
    workerId,
    pollIntervalMs: config.TOOL_EXECUTION_WORKER_POLL_INTERVAL_MS,
    maxPerTick: config.TOOL_EXECUTION_WORKER_MAX_PER_TICK,
  });

  const database = context.get(Database);
  let health: WorkerHealthServer | null = null;
  if (config.TOOL_EXECUTION_WORKER_HEALTH_PORT > 0) {
    health = await startWorkerHealthServer({
      host: config.TOOL_EXECUTION_WORKER_HEALTH_HOST,
      port: config.TOOL_EXECUTION_WORKER_HEALTH_PORT,
      ready: async () => {
        const snapshot = consumer.healthSnapshot();
        if (snapshot.stopped || snapshot.consecutiveFailures >= UNREADY_AFTER_CONSECUTIVE_FAILURES) return false;
        await database.db.execute(sql`SELECT 1`);
        return true;
      },
    });
  }

  const stop = async (): Promise<void> => {
    // Readiness drops first, then the tick in progress drains, then the probe port and the pool close.
    const { drained } = await consumer.stop();
    logger.log({ event: "tool_execution_worker_stopped", component: "tool_execution_worker", workerId, drained });
    await health?.close();
    await context.close();
  };
  return { stop, healthPort: health?.port ?? null };
}

// Only when executed directly, so importing this module from a test does not start a worker.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Crash-only (production readiness R12): an unhandled failure logs one redacted line and exits 1.
  installCrashOnlyHandlers({ component: "tool_execution_worker" });
  let started: Awaited<ReturnType<typeof startToolExecutionWorker>>;
  try {
    started = await startToolExecutionWorker();
  } catch (error) {
    // A worker that cannot boot must exit non-zero and say why, not hang half-initialised.
    new Logger("ToolExecutionWorker").error({
      event: "tool_execution_worker_boot_failed",
      component: "tool_execution_worker",
      errorName: error instanceof Error ? error.name : typeof error,
      errorMessage: sanitizeDiagnosticMessage(error instanceof Error ? error.message : error, {
        fallback: "tool execution worker failed to start", limit: 300,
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
