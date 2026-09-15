import { Injectable, Logger } from "@nestjs/common";
import { env } from "../../config/env.js";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { ToolExecutionService } from "./tool-execution.service.js";

/**
 * The loop that carries out accepted async Function Tool executions.
 *
 * Safe to run several of: executions are claimed in SQL with `FOR UPDATE SKIP LOCKED` and a hashed
 * lease, and every transition is a compare-and-swap on that lease. Nothing here assumes exactly one
 * instance, and nothing trusts this process's clock.
 *
 * One tick does three bounded things, in this order:
 *
 *   1. recover executions whose worker vanished -- released if nothing was sent, `executor_lost` if
 *      dispatch had begun, never sent twice;
 *   2. end accepted executions whose budget ran out before anyone dispatched them;
 *   3. claim and dispatch a bounded batch.
 */
@Injectable()
export class ToolExecutionWorkerConsumer {
  private readonly logger = new Logger("ToolExecutionWorker");
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private inFlight: Promise<void> | null = null;
  private consecutiveFailures = 0;
  private workerId = "tool-execution-worker";

  constructor(private readonly executions: ToolExecutionService) {}

  start(workerId: string): void {
    this.workerId = workerId;
    this.stopped = false;
    this.consecutiveFailures = 0;
    this.timer = setInterval(() => void this.tick(), env().TOOL_EXECUTION_WORKER_POLL_INTERVAL_MS);
    // The worker's lifetime is owned by its binary's signal handlers, not by this interval.
    this.timer.unref?.();
  }

  /**
   * Stop claiming, then let the tick in progress finish. Correctness never depends on the drain: an
   * execution left mid-flight is a lease another worker recovers.
   */
  async stop(): Promise<{ drained: boolean }> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!this.inFlight) return { drained: true };
    const grace = env().TOOL_EXECUTION_WORKER_SHUTDOWN_GRACE_MS;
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
        event: "tool_execution_worker_tick_failed",
        component: "tool_execution_worker",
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
    const recovered = await this.executions.recoverExpired();
    const expired = await this.executions.expireOverdue();
    if (recovered.released + recovered.lost + expired > 0) {
      this.logger.warn({
        event: "tool_executions_recovered",
        component: "tool_execution_worker",
        workerId: this.workerId,
        released: recovered.released,
        lost: recovered.lost,
        expired,
      });
    }

    const claimed = await this.executions.claim(this.workerId, {
      limit: config.TOOL_EXECUTION_WORKER_MAX_PER_TICK,
      leaseMs: config.TOOL_EXECUTION_WORKER_LEASE_MS,
    });
    // Concurrent within the batch, and the batch is the concurrency limit. `allSettled`: one
    // execution's failure is recorded on that execution and must not abandon the rest mid-flight.
    const results = await Promise.allSettled(claimed.map((execution) => this.executions.execute(execution)));
    if (claimed.length > 0) {
      this.logger.log({
        event: "tool_executions_processed",
        component: "tool_execution_worker",
        workerId: this.workerId,
        claimed: claimed.length,
        // Counts only. An argument, a result or a destination must never reach a log line.
        unhandled: results.filter((result) => result.status === "rejected").length,
      });
    }
  }
}
