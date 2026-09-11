import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { env } from "../../config/env.js";
import { CampaignCapacityService } from "./campaign-capacity.service.js";
import { CampaignDispatchService } from "./campaign-dispatch.service.js";
import { CampaignLifecycleService } from "./campaign-lifecycle.service.js";
import { CampaignServerMessagePublisher } from "./campaign-server-message.publisher.js";

/**
 * The process that turns campaigns into calls.
 *
 * ## Why this is not a `setInterval` in the API
 *
 * A timer in the API process runs on every replica at once and disappears when one restarts.
 * Every piece of work here CLAIMS what it does in SQL -- `FOR UPDATE SKIP LOCKED` for
 * campaigns and contacts, a partial unique index for capacity slots, state-scoped updates for
 * transitions -- so running this on ten replicas does each piece of work once, and killing one
 * mid-tick loses nothing that was not already durable.
 *
 * ## The tick, in order
 *
 *   1. recover expired slots      before anything asks how full a campaign is
 *   2. activate due campaigns     scheduled -> in-progress on the database clock
 *   3. reconcile terminal Calls   frees slots so step 5 can use them this same tick
 *   4. expire dispatch windows    stop dialing before trying to dial
 *   5. dispatch                   claim, ask, create Calls
 *   6. finalize                   only once every contact and every slot is settled
 *   7. publish serverMessages     after the state they report is committed
 *
 * The order is the point. Reconciling before dispatching means a finished call's slot is
 * reusable immediately rather than a tick later, and expiring windows before dispatching means
 * a campaign past its deadline does not place one more call on the way out.
 *
 * ## Deliberately NOT one durable job per contact
 *
 * Ten thousand contacts would mean ten thousand `durable_jobs` rows per campaign, with their
 * own leases and retries, to model a queue that `campaign_contacts` already IS -- it is
 * ordered, it has status, and it is indexed for exactly this claim. The generic job engine is
 * still used where it adds something: nothing here needs a payload, a backoff schedule or a
 * dead-letter state that the contact row cannot express.
 */
@Injectable()
export class CampaignWorkerConsumer implements OnModuleDestroy {
  private readonly logger = new Logger(CampaignWorkerConsumer.name);
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  /**
   * Set only by `stop`. Distinct from `stopped`, which is also true before `start` -- a test
   * driving `runOnce` directly has never started the loop, and must not read as shutting down.
   */
  private stopRequested = false;
  /** The tick in progress, if any. `stop` waits on it rather than closing the pool under it. */
  private inFlight: Promise<unknown> | null = null;
  /** Operational health, read by the worker's probes. Never persisted, never exported raw. */
  private health = { lastTickStartedAt: 0, lastTickSucceededAt: 0, consecutiveFailures: 0 };

  constructor(
    private readonly capacity: CampaignCapacityService,
    private readonly lifecycle: CampaignLifecycleService,
    private readonly dispatch: CampaignDispatchService,
    private readonly publisher: CampaignServerMessagePublisher,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  start(workerId: string): void {
    this.stopped = false;
    this.stopRequested = false;
    this.scheduleNext(workerId, 0);
  }

  /**
   * Stops taking work, then waits for the tick in progress -- at most `graceMs`.
   *
   * No new phase and no new contact starts once this is called (see `runOnce`); claimed contacts
   * that had not started are handed back immediately. What is already running is allowed to
   * finish, so the pool is not closed underneath a transaction. If the grace runs out the
   * process exits anyway, and correctness does not depend on having waited: every claim is a
   * lease another worker recovers.
   */
  async stop(graceMs = env().CAMPAIGN_WORKER_SHUTDOWN_GRACE_MS): Promise<{ drained: boolean }> {
    this.stopped = true;
    this.stopRequested = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const running = this.inFlight;
    if (!running) return { drained: true };
    let timeout: NodeJS.Timeout | undefined;
    const drained = await Promise.race([
      running.then(() => true, () => true),
      new Promise<boolean>((resolve) => { timeout = setTimeout(() => resolve(false), graceMs); }),
    ]);
    if (timeout) clearTimeout(timeout);
    return { drained };
  }

  /** Whether the tick loop is doing its job, for the worker's liveness and readiness probes. */
  healthSnapshot(): { stopped: boolean; lastTickStartedAt: number; lastTickSucceededAt: number; consecutiveFailures: number } {
    return { stopped: this.stopped, ...this.health };
  }

  private scheduleNext(workerId: string, delayMs: number): void {
    if (this.stopped) return;
    // Self-scheduling, so a slow pre-dial round trip cannot make two ticks overlap on one
    // instance. Deliberately not unref'd: this timer is what keeps the worker process alive.
    this.timer = setTimeout(() => {
      this.health.lastTickStartedAt = Date.now();
      const tick = this.runOnce(workerId)
        .then(() => {
          this.health.lastTickSucceededAt = Date.now();
          this.health.consecutiveFailures = 0;
        })
        .catch((error) => {
          this.health.consecutiveFailures += 1;
          this.logger.error({
          event: "campaign_worker_tick_failed",
          component: "campaign_worker",
          errorName: error instanceof Error ? error.name : typeof error,
          errorMessage: sanitizeDiagnosticMessage(
            error instanceof Error ? error.message : error,
            { fallback: "worker tick failed", limit: 300 },
          ),
          });
        })
        .finally(() => {
          this.inFlight = null;
          this.scheduleNext(workerId, env().CAMPAIGN_WORKER_POLL_INTERVAL_MS);
        });
      this.inFlight = tick;
    }, delayMs);
  }

  /**
   * One pass. Exposed so tests can drive the worker deterministically rather than sleeping and
   * hoping -- a concurrency test that proves anything cannot be timing-based.
   */
  async runOnce(workerId: string): Promise<{
    recovered: number;
    activated: number;
    reconciled: number;
    expired: number;
    dispatched: number;
    finalized: number;
    published: number;
  }> {
    const config = env();

    const { recovered } = await this.capacity.recoverExpired({ limit: 100 });
    // Deliveries whose worker died mid-request. Without this a message left in `delivering`
    // would never be picked up again -- the claim query only looks at pending and failed --
    // and the customer would silently stop receiving that campaign's messages.
    const { recovered: recoveredDeliveries } = await this.publisher.recoverStalledDeliveries();
    const { activated } = await this.lifecycle.activateDueCampaigns();
    const { reconciled } = await this.lifecycle.reconcileTerminalCalls();
    const { expired } = await this.lifecycle.expireDispatchWindows();

    let dispatched = 0;
    // Shutdown is checked before dispatch and before each campaign, and inside dispatch before
    // each contact. The phases above it only settle state that already exists; dispatch is the
    // one that takes new work, so it is the one that must stop taking it.
    const stopping = () => this.stopRequested;
    const runnable = stopping() ? [] : await this.lifecycle.runnableCampaignIds(config.CAMPAIGN_WORKER_MAX_CAMPAIGNS_PER_TICK);
    for (const campaignId of runnable) {
      if (stopping()) break;
      const result = await this.dispatch.dispatchCampaign(campaignId, workerId, { shouldStop: stopping });
      dispatched += result.dispatched;
    }

    // After dispatch, so a campaign whose last contact just terminalized without a Call --
    // skipped or pre-dial-failed -- finishes on this tick rather than waiting for the next.
    const { finalized } = await this.lifecycle.finalizeCompletedCampaigns();

    // Last, so every message published reports a state that is already committed.
    const { published } = await this.publisher.publishBatch(workerId, config.CAMPAIGN_WORKER_MAX_MESSAGES_PER_TICK);

    return {
      recovered: recovered + recoveredDeliveries,
      activated, reconciled, expired, dispatched, finalized, published,
    };
  }
}
