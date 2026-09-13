import { Injectable, Logger } from "@nestjs/common";
import { env } from "../../config/env.js";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { StructuredOutputRunService } from "./structured-output-run.service.js";

/**
 * The loop that turns ended Calls into extracted results.
 *
 * Safe to run several of. Every piece of work is claimed in SQL -- analyses and runs through
 * `FOR UPDATE SKIP LOCKED` plus a hashed lease, results through a compare-and-swap against that
 * lease -- so nothing here relies on there being exactly one instance, and nothing relies on
 * this process's clock.
 *
 * One tick does three bounded things, in this order:
 *
 *   1. recover work whose worker died, so a crash costs a backoff rather than a result;
 *   2. expand newly ended Calls into runs, which is pure database work;
 *   3. execute a bounded, ORGANIZATION-FAIR batch of runs.
 *
 * Recovery first on purpose: a worker that only ever claimed new work would leave an abandoned
 * run waiting behind every burst of fresh ones.
 */
@Injectable()
export class StructuredOutputWorkerConsumer {
  private readonly logger = new Logger("StructuredOutputWorker");
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private inFlight: Promise<void> | null = null;
  private consecutiveFailures = 0;
  private workerId = "structured-output-worker";

  constructor(private readonly runs: StructuredOutputRunService) {}

  start(workerId: string): void {
    this.workerId = workerId;
    this.stopped = false;
    this.consecutiveFailures = 0;
    const interval = env().STRUCTURED_OUTPUT_WORKER_POLL_INTERVAL_MS;
    this.timer = setInterval(() => void this.tick(), interval);
    // Node keeps the process alive for a pending timer; the worker's lifetime is owned by the
    // signal handlers in its binary, not by this interval.
    this.timer.unref?.();
  }

  /**
   * Stop claiming, then let the tick in progress finish.
   *
   * Readiness drops the moment this is called, so an orchestrator stops routing to a worker
   * that is going away. Correctness never depends on the drain completing: an unfinished claim
   * is a lease another worker recovers.
   */
  async stop(): Promise<{ drained: boolean }> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!this.inFlight) return { drained: true };

    const grace = env().STRUCTURED_OUTPUT_WORKER_SHUTDOWN_GRACE_MS;
    const drained = await Promise.race([
      this.inFlight.then(() => true),
      new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), grace).unref?.();
      }),
    ]);
    return { drained };
  }

  healthSnapshot(): { stopped: boolean; consecutiveFailures: number } {
    return { stopped: this.stopped, consecutiveFailures: this.consecutiveFailures };
  }

  /** Exposed so a test can drive exactly one tick instead of waiting on wall-clock time. */
  async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    const work = this.runTick();
    this.inFlight = work;
    try {
      await work;
      this.consecutiveFailures = 0;
    } catch (error) {
      this.consecutiveFailures += 1;
      this.logger.error({
        event: "structured_output_worker_tick_failed",
        component: "structured_output_worker",
        workerId: this.workerId,
        consecutiveFailures: this.consecutiveFailures,
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: sanitizeDiagnosticMessage(error, { fallback: "tick failed", limit: 300 }),
      });
    } finally {
      this.running = false;
      this.inFlight = null;
    }
  }

  private async runTick(): Promise<void> {
    const config = env();

    const recovered = await this.runs.recoverExpired();
    if (recovered.runs + recovered.analyses + recovered.deadLettered > 0) {
      this.logger.warn({
        event: "structured_output_work_recovered",
        component: "structured_output_worker",
        workerId: this.workerId,
        ...recovered,
      });
    }

    const analyses = await this.runs.claimAnalyses(
      this.workerId,
      config.STRUCTURED_OUTPUT_WORKER_MAX_ANALYSES_PER_TICK,
      config.STRUCTURED_OUTPUT_WORKER_LEASE_MS,
    );
    for (const claimed of analyses) {
      if (this.stopped) break;
      await this.runs.expand(claimed.analysis, claimed.leaseToken);
    }

    const runs = await this.runs.claimRuns(this.workerId, {
      limit: config.STRUCTURED_OUTPUT_WORKER_MAX_RUNS_PER_TICK,
      perOrg: config.STRUCTURED_OUTPUT_WORKER_MAX_RUNS_PER_ORG_PER_TICK,
      leaseMs: config.STRUCTURED_OUTPUT_WORKER_LEASE_MS,
    });

    /**
     * Executed concurrently within the claimed batch, and the batch is the concurrency limit.
     *
     * The tick claims at most `MAX_RUNS_PER_TICK` and never starts another tick while one is
     * running, so provider requests in flight are bounded by configuration rather than by how
     * many calls happened to end at once. `allSettled` rather than `all`: one run's failure is
     * recorded on that run and must not abandon the rest of the batch mid-flight.
     */
    const results = await Promise.allSettled(runs.map((claimed) => this.runs.executeClaimed(claimed)));
    const failed = results.filter((result) => result.status === "rejected").length;

    if (runs.length > 0) {
      this.logger.log({
        event: "structured_output_runs_processed",
        component: "structured_output_worker",
        workerId: this.workerId,
        claimed: runs.length,
        // Low-cardinality counts only. A result value, a transcript or a schema must never
        // reach a log line -- see the PII rule in the ledger.
        unhandled: failed,
      });
    }
  }
}
