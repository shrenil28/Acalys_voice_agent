import "reflect-metadata";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FilesWorkerModule } from "../files-worker.module.js";
import { FileIngestionConsumer } from "../modules/files/ingestion/file-ingestion.consumer.js";
import { FileIngestionService } from "../modules/files/ingestion/file-ingestion.service.js";
import { env } from "../config/env.js";
import { sql } from "drizzle-orm";
import { Database } from "../common/db/database.js";
import { startWorkerHealthServer, type WorkerHealthServer } from "../common/health/worker-health-server.js";
import { installCrashOnlyHandlers } from "../common/process/crash-only.js";
import { sanitizeDiagnosticMessage } from "../common/security/diagnostics.js";

const UNREADY_AFTER_CONSECUTIVE_FAILURES = 3;

/**
 * The File ingestion worker.
 *
 * A separate process from the API on purpose. Ingestion runs PDF.js over untrusted customer
 * documents; the containment argument for that dependency is that a document which defeats
 * the parser's limits kills a worker whose lease expires and returns its job to the queue,
 * rather than taking down the control plane. Running this inside the API process would
 * discard that guarantee entirely.
 *
 * Scale by running more of these. Job leasing is `FOR UPDATE SKIP LOCKED` with
 * database-clock lease authority, so instances never need to know about each other.
 */
export async function startFilesWorker(): Promise<{ stop: () => Promise<void>; healthPort: number | null }> {
  const logger = new Logger("FilesWorker");
  const config = env();
  const context = await NestFactory.createApplicationContext(FilesWorkerModule, { logger: ["error", "warn", "log"] });

  const consumer = context.get(FileIngestionConsumer);
  const ingestion = context.get(FileIngestionService);
  // Identifies the lease holder in `durable_jobs.worker_id`. The pid distinguishes several
  // workers on one host, which is what makes a stuck lease attributable to a real process.
  const workerId = `files-${hostname()}-${process.pid}`.slice(0, 128);

  consumer.start(workerId);

  // Abandoned upload reservations are swept on a slow, independent timer rather than in the
  // job loop: they are not jobs, and tying their collection to job throughput would leave
  // them accumulating exactly when the queue is busy.
  const reaper = setInterval(() => {
    ingestion.reapAbandonedUploads().catch((error) => logger.warn({
      event: "abandoned_upload_reap_failed",
      component: "files_worker",
      errorName: error instanceof Error ? error.name : typeof error,
    }));
  }, Math.max(60_000, config.FILE_UPLOAD_WINDOW_SECONDS * 250));

  logger.log({
    event: "files_worker_started", component: "files_worker",
    workerId, storageProvider: config.FILE_STORAGE_PROVIDER, embeddingProvider: config.EMBEDDING_PROVIDER,
  });

  // Neither timer is unref'd: they are what keep this process alive, and `stop()` below is
  // what ends it. See the note in FileIngestionConsumer.scheduleNext.
  // Ready means able to do the job NOW: the database answers, recent ticks are not all failing, and
  // shutdown has not begun (production readiness R8). A hung pool reads as not ready rather than as a
  // probe that never returns.
  const database = context.get(Database);
  let health: WorkerHealthServer | null = null;
  if (config.FILES_WORKER_HEALTH_PORT > 0) {
    health = await startWorkerHealthServer({
      host: config.FILES_WORKER_HEALTH_HOST,
      port: config.FILES_WORKER_HEALTH_PORT,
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
    clearInterval(reaper);
    consumer.stop();
    logger.log({ event: "files_worker_stopped", component: "files_worker", workerId });
    await health?.close();
    await context.close();
  };
  return { stop, healthPort: health?.port ?? null };
}

// Only when executed directly, so importing this module from a test does not start a worker.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Crash-only (production readiness R12): an unhandled failure logs one redacted line and exits 1.
  installCrashOnlyHandlers({ component: "files_worker" });
  let started: Awaited<ReturnType<typeof startFilesWorker>>;
  try {
    started = await startFilesWorker();
  } catch (error) {
    // A worker that cannot boot must exit non-zero and say why, so the orchestrator restarts it and an
    // operator can see the cause -- not hang half-initialised looking alive.
    new Logger("FilesWorker").error({
      event: "files_worker_boot_failed",
      component: "files_worker",
      errorName: error instanceof Error ? error.name : typeof error,
      errorMessage: sanitizeDiagnosticMessage(error instanceof Error ? error.message : error, {
        fallback: "files worker failed to start", limit: 300,
      }),
    });
    process.exit(1);
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      // In-flight work is not cancelled: its lease simply expires and another worker picks
      // it up. Ingestion is idempotent by processing version, so that is safe.
      void started.stop().then(() => process.exit(0));
    });
  }
}
