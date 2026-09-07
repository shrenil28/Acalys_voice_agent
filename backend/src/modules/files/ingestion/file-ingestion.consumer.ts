import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { sanitizeDiagnosticMessage } from "../../../common/security/diagnostics.js";
import { env } from "../../../config/env.js";
import { DurableJobService, type DurableJobClaim } from "../../durable-jobs/durable-job.service.js";
import { FILE_INGESTION_JOB_KIND, FILE_PURGE_JOB_KIND } from "../file.service.js";
import { FileIngestionService } from "./file-ingestion.service.js";
import { KNOWLEDGE_BASE_INDEX_JOB_KIND } from "../../knowledge-bases/knowledge-base.service.js";
import { KnowledgeBaseIndexService } from "../../knowledge-bases/knowledge-base-index.service.js";

/**
 * The durable-job consumer for File ingestion and purge.
 *
 * It owns no state machine of its own. Leasing, attempt budgets, backoff, dead-lettering
 * and crash recovery all belong to {@link DurableJobService}, which already implements them
 * with database-clock lease authority and hashed lease tokens; a second queue here would be
 * a second set of those semantics to get wrong. This class is the loop and the mapping from
 * an ingestion outcome onto success/failure.
 *
 * Deliberately a separate process from the API (`npm run files:worker`). Ingestion parses
 * untrusted customer documents through PDF.js; a document that defeats the parser's limits
 * must be able to take down a worker whose lease simply expires and returns the job to the
 * queue, never the control plane.
 */
/** Mirrors the `max_attempts` the Knowledge Base index job is enqueued with. */
const INDEX_MAX_ATTEMPTS = 5;

@Injectable()
export class FileIngestionConsumer implements OnModuleDestroy {
  private readonly logger = new Logger(FileIngestionConsumer.name);
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;

  constructor(
    private readonly jobs: DurableJobService,
    private readonly ingestion: FileIngestionService,
    private readonly knowledgeBaseIndex: KnowledgeBaseIndexService,
  ) {}

  onModuleDestroy(): void {
    this.stop();
  }

  start(workerId: string): void {
    this.stopped = false;
    this.scheduleNext(workerId, 0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private scheduleNext(workerId: string, delayMs: number): void {
    if (this.stopped) return;
    // Self-scheduling rather than setInterval: the next tick is only armed once the current
    // one has fully settled, so a slow ingestion can never overlap itself on this instance.
    this.timer = setTimeout(() => {
      this.runOnce(workerId)
        .catch((error) => this.logger.error({
          event: "file_worker_tick_failed",
          component: "file_ingestion_consumer",
          errorName: error instanceof Error ? error.name : typeof error,
          // The name alone said nothing an operator could act on. Sanitized and bounded, so
          // a provider or driver message cannot carry customer content into a log line.
          errorMessage: sanitizeDiagnosticMessage(
            error instanceof Error ? error.message : error,
            { fallback: "worker tick failed", limit: 300 },
          ),
        }))
        .finally(() => this.scheduleNext(workerId, env().FILE_INGESTION_POLL_INTERVAL_MS));
    }, delayMs);
    /**
     * Deliberately NOT unref'd.
     *
     * This timer is the only thing keeping the worker process alive: it holds no server
     * socket, and its database pool opens connections lazily. Unref'ing it made the worker
     * boot, log that it had started, and exit(0) before its first tick -- a process that
     * looked healthy in every log and ingested nothing, forever. Shutdown does not need the
     * unref either: `stop()` clears this timer on SIGINT/SIGTERM and on module destroy.
     */
  }

  /**
   * One tick: recover expired leases, then take at most one job of each kind.
   *
   * One at a time on purpose. Ingestion is memory-bound -- a large PDF and its extracted
   * text are both resident -- so concurrency within a worker trades a bounded footprint for
   * throughput that is better bought by running more workers.
   */
  async runOnce(workerId: string): Promise<void> {
    await this.jobs.recoverExpired({ limit: 50 });
    await this.consumeOne(workerId, FILE_INGESTION_JOB_KIND, (claim) => this.runIngestion(claim));
    await this.consumeOne(workerId, FILE_PURGE_JOB_KIND, (claim) => this.runPurge(claim));
    await this.consumeOne(workerId, KNOWLEDGE_BASE_INDEX_JOB_KIND, (claim) => this.runIndex(claim));
  }

  private async consumeOne(
    workerId: string,
    kind: string,
    run: (claim: DurableJobClaim) => Promise<void>,
  ): Promise<void> {
    const claim = await this.jobs.claimNext(kind, workerId, { leaseMs: env().FILE_INGESTION_LEASE_MS });
    if (!claim) return;
    try {
      await run(claim);
    } catch (error) {
      // An unexpected fault is retryable by default. Classification that says otherwise is
      // made deliberately, by the ingestion service, from a failure it recognises.
      await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "worker_fault",
        message: error instanceof Error ? error.name : "unknown",
        retryable: true,
      }).catch(() => {});
    }
  }

  private async runIngestion(claim: DurableJobClaim): Promise<void> {
    const fileId = typeof claim.payload.fileId === "string" ? claim.payload.fileId : null;
    if (!fileId) {
      // A malformed payload will never become well-formed; retrying it only delays the
      // dead-letter it is already destined for.
      await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "invalid_payload", message: "Ingestion job payload has no fileId.", retryable: false,
      });
      return;
    }

    const outcome = await this.ingestion.ingest(claim.orgId, fileId);
    if (outcome.kind === "ingested" || outcome.kind === "obsolete") {
      await this.jobs.reportSuccess(claim.orgId, claim.jobId, claim.leaseToken,
        outcome.kind === "ingested"
          ? { chunkCount: outcome.chunkCount, processingVersion: outcome.processingVersion }
          : { skipped: outcome.reason });
      return;
    }

    /**
     * The last retryable attempt has to close the File out itself.
     *
     * `reportFailure` will dead-letter the job when the budget is spent, but the File is
     * still sitting in `processing` -- the queue has given up while the resource claims to
     * be working, with nothing left that would ever correct it.
     */
    const exhausted = outcome.retryable && claim.attempt >= this.maxAttempts();
    if (exhausted) {
      await this.ingestion.markExhausted(claim.orgId, fileId, outcome.code);
    }
    await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
      code: outcome.code,
      message: outcome.code,
      retryable: outcome.retryable && !exhausted,
    });
  }

  private async runPurge(claim: DurableJobClaim): Promise<void> {
    const fileId = typeof claim.payload.fileId === "string" ? claim.payload.fileId : null;
    if (!fileId) {
      await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "invalid_payload", message: "Purge job payload has no fileId.", retryable: false,
      });
      return;
    }
    // A storage backend that is momentarily unavailable must not strand the File in
    // `deleting`: the purge stays retryable so the object is eventually removed.
    await this.ingestion.purge(claim.orgId, fileId);
    await this.jobs.reportSuccess(claim.orgId, claim.jobId, claim.leaseToken, { purged: true });
  }

  private async runIndex(claim: DurableJobClaim): Promise<void> {
    const knowledgeBaseId = typeof claim.payload.knowledgeBaseId === "string" ? claim.payload.knowledgeBaseId : null;
    if (!knowledgeBaseId) {
      await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "invalid_payload", message: "Index job payload has no knowledgeBaseId.", retryable: false,
      });
      return;
    }

    const outcome = await this.knowledgeBaseIndex.index(claim.orgId, knowledgeBaseId);
    if (outcome.kind === "indexed" || outcome.kind === "obsolete") {
      await this.jobs.reportSuccess(claim.orgId, claim.jobId, claim.leaseToken,
        outcome.kind === "indexed"
          ? { embeddedChunks: outcome.embeddedChunks, indexedChunkCount: outcome.totalChunks }
          : { skipped: outcome.reason });
      return;
    }

    // Same close-out obligation as ingestion: a Knowledge Base left in `indexing` after the
    // queue gave up would claim to be working with nothing left to work on it.
    const exhausted = outcome.retryable && claim.attempt >= INDEX_MAX_ATTEMPTS;
    if (exhausted) await this.knowledgeBaseIndex.markExhausted(claim.orgId, knowledgeBaseId, outcome.code);
    await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
      code: outcome.code, message: outcome.code, retryable: outcome.retryable && !exhausted,
    });
  }

  private maxAttempts(): number {
    return env().FILE_INGESTION_MAX_ATTEMPTS;
  }
}
