import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { env } from "../../config/env.js";
import {
  evaluateNotFoundDefinitiveThreshold,
  requiresStatusPrecheckBeforeRedispatch,
  shouldBlockRedispatch,
} from "./call-dispatch-orchestrator-decisions.js";
import { StubCallTransportProvider } from "./adapters/stub-call-transport-provider.js";
import type { CallTransportProvider, TransportStatusResult } from "./call-transport-provider.js";
import type { CallDispatcherService, DispatchClaim } from "./call-dispatcher.service.js";

type InFlightEntry = {
  attemptId: string;
  jobId: string;
  orgId: string;
  callId: string;
  leaseToken: string;
  providerIdempotencyKey: string;
  confirmed: boolean;
  providerDispatchId: string | null;
  consecutiveNotFoundDefinitive: number;
  unconfirmedSinceMs: number;
};

export type OrchestratorConfig = {
  pollIntervalMs: number;
  maxClaimsPerTick: number;
  maxLocalInFlight: number;
  maxConcurrentPerTick: number;
  claimLeaseMs: number;
  heartbeatExtensionMs: number;
  notFoundDefinitiveThreshold: number;
  maxUnconfirmedDwellMs: number;
};

export function defaultOrchestratorConfig(): OrchestratorConfig {
  const config = env();
  return {
    pollIntervalMs: config.DISPATCH_ORCHESTRATOR_POLL_INTERVAL_MS,
    maxClaimsPerTick: config.DISPATCH_ORCHESTRATOR_MAX_CLAIMS_PER_TICK,
    maxLocalInFlight: config.DISPATCH_ORCHESTRATOR_MAX_LOCAL_IN_FLIGHT,
    maxConcurrentPerTick: config.DISPATCH_ORCHESTRATOR_MAX_CONCURRENT_PER_TICK,
    claimLeaseMs: config.DISPATCH_ORCHESTRATOR_CLAIM_LEASE_MS,
    heartbeatExtensionMs: config.DISPATCH_ORCHESTRATOR_HEARTBEAT_EXTENSION_MS,
    notFoundDefinitiveThreshold: config.DISPATCH_ORCHESTRATOR_NOT_FOUND_THRESHOLD,
    maxUnconfirmedDwellMs: config.DISPATCH_ORCHESTRATOR_MAX_UNCONFIRMED_DWELL_MS,
  };
}

@Injectable()
export class CallDispatchOrchestratorService implements OnModuleDestroy {
  private readonly logger = new Logger(CallDispatchOrchestratorService.name);
  private readonly inFlight = new Map<string, InFlightEntry>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;

  constructor(
    private readonly dispatcher: CallDispatcherService,
    private readonly transport: CallTransportProvider,
    private readonly config: OrchestratorConfig = defaultOrchestratorConfig(),
  ) {}

  onModuleDestroy(): void {
    this.stop();
  }

  start(workerId: string): void {
    // Fail closed: the stub must never silently drive real customer calls in production. This
    // check only fires when execution is actually about to begin, so a control-plane-only
    // deployment (this method never called) still boots fine without a real provider.
    if (env().NODE_ENV === "production" && this.transport instanceof StubCallTransportProvider) {
      throw new Error("Refusing to start the dispatch orchestrator against the stub CallTransportProvider in production.");
    }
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
    // Self-scheduling, not setInterval: the next tick is only scheduled after the current one
    // fully settles, so a slow tick can never overlap the next one on this instance.
    this.timer = setTimeout(() => {
      this.runOnce(workerId)
        .catch((error) => this.logger.error({
          event: "orchestrator_tick_failed",
          component: "call_dispatch_orchestrator",
          errorName: error instanceof Error ? error.name : typeof error,
        }))
        .finally(() => this.scheduleNext(workerId, this.config.pollIntervalMs));
    }, delayMs);
  }

  async runOnce(workerId: string): Promise<void> {
    await this.dispatcher.recoverExpired({});
    await this.processInFlight();
    await this.claimAndDispatch(workerId);
    // Upkeep never blocks dispatch: a transport that cannot tidy up this tick tries next tick.
    await this.transport.maintain?.().catch(() => undefined);
  }

  private async processInFlight(): Promise<void> {
    const entries = [...this.inFlight.values()];
    for (let index = 0; index < entries.length; index += this.config.maxConcurrentPerTick) {
      const batch = entries.slice(index, index + this.config.maxConcurrentPerTick);
      await Promise.allSettled(batch.map((entry) => this.processEntry(entry)));
    }
  }

  private async processEntry(entry: InFlightEntry): Promise<void> {
    try {
      await this.dispatcher.heartbeat(entry.orgId, entry.jobId, entry.leaseToken, this.config.heartbeatExtensionMs);
    } catch {
      // Stale/expired/lost ownership: drop local tracking silently. Never infer cancellation
      // intent from this rejection alone -- a different legitimate owner may now be managing
      // the same external execution, and calling transport.cancel() here could kill a call it
      // correctly dispatched. See the design spec's "Cancellation" section.
      this.inFlight.delete(entry.attemptId);
      return;
    }

    const status = await this.transport.getStatus({
      providerIdempotencyKey: entry.providerIdempotencyKey,
      providerDispatchId: entry.providerDispatchId,
    });

    if (entry.confirmed) {
      await this.resolveConfirmed(entry, status);
    } else {
      await this.resolveUnconfirmed(entry, status);
    }
  }

  private async resolveUnconfirmed(entry: InFlightEntry, status: TransportStatusResult): Promise<void> {
    try {
      if (status.status === "completed") {
        await this.dispatcher.acknowledgeDispatched(entry.orgId, entry.jobId, entry.leaseToken, entry.providerDispatchId ?? undefined);
        await this.dispatcher.reportCompletion(entry.orgId, entry.jobId, entry.leaseToken, { endedReason: status.endedReason });
        this.inFlight.delete(entry.attemptId);
        return;
      }
      if (status.status === "in_progress") {
        await this.dispatcher.acknowledgeDispatched(entry.orgId, entry.jobId, entry.leaseToken, entry.providerDispatchId ?? undefined);
        await this.dispatcher.reportInProgress(entry.orgId, entry.jobId, entry.leaseToken);
        entry.confirmed = true;
        entry.consecutiveNotFoundDefinitive = 0;
        return;
      }
      if (status.status === "ringing") {
        await this.dispatcher.acknowledgeDispatched(entry.orgId, entry.jobId, entry.leaseToken, entry.providerDispatchId ?? undefined);
        await this.dispatcher.reportRinging(entry.orgId, entry.jobId, entry.leaseToken);
        entry.confirmed = true;
        entry.consecutiveNotFoundDefinitive = 0;
        return;
      }
      if (status.status === "failed") {
        await this.dispatcher.reportFailure(entry.orgId, entry.jobId, entry.leaseToken, {
          code: status.code, message: status.message, retryable: status.retryable,
        });
        this.inFlight.delete(entry.attemptId);
        return;
      }
      if (status.status === "not_found_definitive") {
        entry.consecutiveNotFoundDefinitive += 1;
        if (evaluateNotFoundDefinitiveThreshold(entry.consecutiveNotFoundDefinitive, this.config.notFoundDefinitiveThreshold) === "fail") {
          await this.dispatcher.reportFailure(entry.orgId, entry.jobId, entry.leaseToken, {
            code: "transport_status_unresolved",
            message: "Transport definitively has no record of this dispatch attempt.",
            retryable: true,
          });
          this.inFlight.delete(entry.attemptId);
        }
        return;
      }
      // "unknown": never a definitive signal in this slice. Keep waiting; the heartbeat already
      // ran above, so the lease stays alive.
      entry.consecutiveNotFoundDefinitive = 0;
      if (Date.now() - entry.unconfirmedSinceMs > this.config.maxUnconfirmedDwellMs) {
        this.logger.warn({ event: "transport_dispatch_unconfirmed_stale", component: "call_dispatch_orchestrator" });
      }
    } catch {
      // A dispatcher-side rejection here means this attempt was already resolved elsewhere
      // (e.g. cancelled) between the heartbeat above and this mutation. Stop tracking it.
      this.inFlight.delete(entry.attemptId);
    }
  }

  private async resolveConfirmed(entry: InFlightEntry, status: TransportStatusResult): Promise<void> {
    try {
      if (status.status === "in_progress") {
        await this.dispatcher.reportInProgress(entry.orgId, entry.jobId, entry.leaseToken);
        entry.consecutiveNotFoundDefinitive = 0;
        return;
      }
      if (status.status === "ringing") {
        await this.dispatcher.reportRinging(entry.orgId, entry.jobId, entry.leaseToken);
        entry.consecutiveNotFoundDefinitive = 0;
        return;
      }
      if (status.status === "completed") {
        await this.dispatcher.reportCompletion(entry.orgId, entry.jobId, entry.leaseToken, { endedReason: status.endedReason });
        this.inFlight.delete(entry.attemptId);
        return;
      }
      if (status.status === "failed") {
        await this.dispatcher.reportFailure(entry.orgId, entry.jobId, entry.leaseToken, {
          code: status.code, message: status.message, retryable: status.retryable,
        });
        this.inFlight.delete(entry.attemptId);
        return;
      }
      if (status.status === "not_found_definitive") {
        entry.consecutiveNotFoundDefinitive += 1;
        if (evaluateNotFoundDefinitiveThreshold(entry.consecutiveNotFoundDefinitive, this.config.notFoundDefinitiveThreshold) === "fail") {
          await this.dispatcher.reportFailure(entry.orgId, entry.jobId, entry.leaseToken, {
            code: "transport_status_lost_after_dispatch",
            message: "Transport definitively lost a previously confirmed dispatch.",
            retryable: false,
          });
          this.inFlight.delete(entry.attemptId);
        }
        return;
      }
      entry.consecutiveNotFoundDefinitive = 0;
    } catch {
      this.inFlight.delete(entry.attemptId);
    }
  }

  private async claimAndDispatch(workerId: string): Promise<void> {
    const headroom = this.config.maxLocalInFlight - this.inFlight.size;
    if (headroom <= 0) return;
    const limit = Math.min(this.config.maxClaimsPerTick, headroom);
    for (let i = 0; i < limit; i += 1) {
      const claim = await this.dispatcher.claimNext(workerId, { candidateOrganizations: 32, leaseMs: this.config.claimLeaseMs });
      if (!claim) return;
      await this.dispatchClaim(claim);
    }
  }

  private async dispatchClaim(claim: DispatchClaim): Promise<void> {
    const preceding = await this.dispatcher.getPrecedingAttemptTransportState(claim.orgId, claim.jobId, claim.attempt);
    const capability = this.transport.capabilities.idempotentDispatch;

    if (shouldBlockRedispatch(capability, preceding)) {
      await this.dispatcher.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "transport_reconciliation_required",
        message: "A prior dispatch attempt for this call had an unresolved external side effect and this provider does not guarantee safe redispatch.",
        retryable: false,
      });
      return;
    }

    if (requiresStatusPrecheckBeforeRedispatch(capability, preceding)) {
      const precheck = await this.transport.getStatus({ providerIdempotencyKey: claim.providerIdempotencyKey, providerDispatchId: null });
      if (precheck.status === "in_progress" || precheck.status === "ringing" || precheck.status === "completed") {
        this.trackUnconfirmed(claim);
        return;
      }
    }

    await this.dispatcher.recordTransportDispatchIntent(claim.orgId, claim.jobId, claim.leaseToken);
    const result = await this.transport.dispatch({
      attemptId: claim.attemptId,
      callId: claim.callId,
      orgId: claim.orgId,
      providerIdempotencyKey: claim.providerIdempotencyKey,
      runtime: claim.runtime,
    });

    if (result.outcome === "dispatched") {
      await this.dispatcher.acknowledgeDispatched(claim.orgId, claim.jobId, claim.leaseToken, result.providerDispatchId);
      this.inFlight.set(claim.attemptId, {
        attemptId: claim.attemptId, jobId: claim.jobId, orgId: claim.orgId, callId: claim.callId,
        leaseToken: claim.leaseToken, providerIdempotencyKey: claim.providerIdempotencyKey,
        confirmed: true, providerDispatchId: result.providerDispatchId,
        consecutiveNotFoundDefinitive: 0, unconfirmedSinceMs: Date.now(),
      });
      return;
    }
    if (result.outcome === "failed") {
      await this.dispatcher.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: result.code, message: result.message, retryable: result.retryable,
      });
      return;
    }
    this.trackUnconfirmed(claim);
  }

  private trackUnconfirmed(claim: DispatchClaim): void {
    this.inFlight.set(claim.attemptId, {
      attemptId: claim.attemptId, jobId: claim.jobId, orgId: claim.orgId, callId: claim.callId,
      leaseToken: claim.leaseToken, providerIdempotencyKey: claim.providerIdempotencyKey,
      confirmed: false, providerDispatchId: null,
      consecutiveNotFoundDefinitive: 0, unconfirmedSinceMs: Date.now(),
    });
  }
}
