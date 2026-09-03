import { Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { databaseAuthorityNow } from "../../../common/db/authority-time.js";
import { Database } from "../../../common/db/database.js";
import { calls, runtimeSessions } from "../../../common/db/schema.js";
import { ApiError } from "../../../common/errors/api-error.js";
import { DurableJobService } from "../../durable-jobs/durable-job.service.js";
import { hasLiveExecutionLease } from "../runtime-execution-fence.js";
import { RecordingCoordinatorService, type RecordingAuthority } from "./recording-coordinator.service.js";

export const RECORDING_RECONCILE_JOB_KIND = "call.recording.reconcile";

/**
 * How long after a Call's recording work is armed the first reconciliation pass runs.
 *
 * Long enough that a healthy worker finishes normally and the pass finds nothing to do, short
 * enough that a crashed one does not leave a recorder running for an unbounded time. The
 * reconciler is a safety net, not the primary path.
 */
const FIRST_PASS_DELAY_MS = 60_000;
const REARM_DELAY_MS = 30_000;

/**
 * Bounded re-arming. A Call that runs for hours legitimately re-arms many times, but the
 * budget stops a job from re-arming forever if a session somehow never reaches a terminal
 * state -- at which point the dead-lettered job is the durable, inspectable evidence.
 */
const MAX_REARMS = 480;

export type RecordingReconcileOutcome =
  | { kind: "idle" }
  | { kind: "rearmed"; callId: string; reason: "live_worker" | "unsettled" }
  | { kind: "converged"; callId: string; settled: boolean; action: string }
  | { kind: "exhausted"; callId: string }
  | { kind: "failed"; callId: string; code: string };

/**
 * Crash recovery for the recording lifecycle.
 *
 * The live worker is the primary driver; this is what happens when that worker dies between
 * committing an intent and committing its outcome. It rides the existing durable job engine --
 * claim, lease, backoff, dead-letter -- rather than introducing a second job runner, so
 * retries are bounded and every failure lands in a row an operator can read.
 */
@Injectable()
export class RecordingReconciliationService {
  constructor(
    private readonly database: Database,
    private readonly jobs: DurableJobService,
    private readonly coordinator: RecordingCoordinatorService,
  ) {}

  /** Arm the safety net. Called once, when the artifact for a Call is established. */
  async arm(orgId: string, callId: string, options: { delayMs?: number } = {}): Promise<{ jobId: string }> {
    const delayMs = options.delayMs ?? FIRST_PASS_DELAY_MS;
    return this.jobs.enqueue(orgId, RECORDING_RECONCILE_JOB_KIND, { callId, rearm: 0 }, {
      availableAt: new Date(Date.now() + delayMs),
      maxAttempts: 5,
    });
  }

  /**
   * Claim and process one reconciliation job.
   *
   * Returns `idle` when there is nothing to claim, so a caller can poll without treating an
   * empty queue as an error.
   */
  async runOnce(workerId: string, options: { leaseMs?: number } = {}): Promise<RecordingReconcileOutcome> {
    const claim = await this.jobs.claimNext(RECORDING_RECONCILE_JOB_KIND, workerId, options);
    if (!claim) return { kind: "idle" };

    const callId = typeof claim.payload.callId === "string" ? claim.payload.callId : null;
    const rearm = typeof claim.payload.rearm === "number" && Number.isInteger(claim.payload.rearm)
      ? claim.payload.rearm
      : 0;
    if (!callId) {
      // A malformed payload cannot become well-formed on retry, so it dead-letters immediately
      // rather than burning the whole attempt budget rediscovering that.
      await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "recording_reconcile_payload_invalid",
        message: "The reconciliation payload does not name a Call.",
        retryable: false,
      });
      return { kind: "failed", callId: "", code: "recording_reconcile_payload_invalid" };
    }

    const authority: RecordingAuthority = {
      kind: "reconciler",
      workerId,
      jobId: claim.jobId,
    };

    try {
      const context = await this.readContext(claim.orgId, callId);
      if (!context) {
        // The Call or its session is gone; there is nothing left to converge and nothing to
        // repair. Succeed rather than retry: retrying cannot change the answer.
        await this.jobs.reportSuccess(claim.orgId, claim.jobId, claim.leaseToken, { outcome: "absent" });
        return { kind: "converged", callId, settled: true, action: "none" };
      }

      if (context.liveWorker) {
        // A live worker owns this Call. Re-arm rather than retry: consuming an attempt here
        // would exhaust the budget on a healthy long Call and dead-letter its safety net.
        return this.rearm(claim, callId, rearm, "live_worker");
      }

      const result = context.terminal
        ? await this.coordinator.finalizeCall(authority, { orgId: claim.orgId, callId })
        : await this.coordinator.converge(authority, { orgId: claim.orgId, callId });

      if (!result.settled && !context.terminal) {
        return this.rearm(claim, callId, rearm, "unsettled");
      }
      if (!result.settled) {
        // Terminal Call, still unsettled: a real failure to converge. Let the durable job's own
        // retry and dead-letter path bound it, so the evidence lands somewhere inspectable.
        const outcome = await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
          code: "recording_not_converged",
          message: result.detail ?? "Recording did not converge for an ended Call.",
          retryable: true,
        });
        await this.abandonIfDeadLettered(outcome.state, authority, claim.orgId, callId, {
          code: "recording_reconciliation_exhausted",
          message: "Recording reconciliation exhausted its retry budget without converging.",
        });
        return { kind: "failed", callId, code: "recording_not_converged" };
      }

      await this.jobs.reportSuccess(claim.orgId, claim.jobId, claim.leaseToken, {
        artifactId: result.artifactId,
        artifactState: result.artifactState,
        action: result.action,
      });
      return { kind: "converged", callId, settled: true, action: result.action };
    } catch (error) {
      const conflictWithLiveWorker = error instanceof ApiError && error.code === "RECORDING_EXECUTION_LEASE_LIVE";
      if (conflictWithLiveWorker) {
        // A worker claimed the Call between our check and our write. That is the fence doing
        // its job, not a failure.
        return this.rearm(claim, callId, rearm, "live_worker");
      }
      const outcome = await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: error instanceof ApiError ? error.code : "recording_reconcile_failed",
        message: error instanceof Error ? error.message : "Recording reconciliation failed.",
        retryable: true,
      });
      await this.abandonIfDeadLettered(outcome.state, authority, claim.orgId, callId, {
        code: "recording_reconciliation_exhausted",
        message: "Recording reconciliation exhausted its retry budget after repeated failures.",
      });
      return {
        kind: "failed",
        callId,
        code: error instanceof ApiError ? error.code : "recording_reconcile_failed",
      };
    }
  }

  /**
   * Complete this job and schedule a fresh one, instead of failing it.
   *
   * Re-arming and retrying look similar but mean different things. A retry says "this attempt
   * was wrong"; re-arming says "there was correctly nothing to do yet". Conflating them would
   * spend a long Call's attempt budget on its own good health.
   */
  private async rearm(
    claim: { orgId: string; jobId: string; leaseToken: string },
    callId: string,
    rearm: number,
    reason: "live_worker" | "unsettled",
  ): Promise<RecordingReconcileOutcome> {
    if (rearm >= MAX_REARMS) {
      const outcome = await this.jobs.reportFailure(claim.orgId, claim.jobId, claim.leaseToken, {
        code: "recording_reconcile_rearm_budget_exhausted",
        message: "Recording reconciliation re-armed too many times without reaching a terminal Call.",
        retryable: false,
      });
      await this.abandonIfDeadLettered(
        outcome.state,
        { kind: "reconciler", workerId: "rearm-budget", jobId: claim.jobId },
        claim.orgId,
        callId,
        {
          code: "recording_reconciliation_rearm_budget_exhausted",
          message: "Recording reconciliation re-armed to its budget without the Call reaching a terminal state.",
        },
      );
      return { kind: "exhausted", callId };
    }
    await this.jobs.reportSuccess(claim.orgId, claim.jobId, claim.leaseToken, { outcome: `rearmed:${reason}` });
    await this.jobs.enqueue(claim.orgId, RECORDING_RECONCILE_JOB_KIND, { callId, rearm: rearm + 1 }, {
      availableAt: new Date(Date.now() + REARM_DELAY_MS),
      maxAttempts: 5,
    });
    return { kind: "rearmed", callId, reason };
  }

  /**
   * When the safety net is gone, say so in the artifact.
   *
   * `pending` and `recording` are claims about the FUTURE -- they assert that some durable actor
   * is still expected to make progress. `arm()` runs exactly once per Call, and a dead-lettered
   * job is never re-claimed, so once this job dead-letters that assertion is false and nothing
   * will ever revisit the artifact again. Leaving it non-terminal makes it immortally `pending`,
   * which misleads every later reader about whether it is worth waiting for.
   *
   * Only on `dead_letter`. A `retry_wait` job still has a durable actor behind it, and marking
   * the artifact failed there would be the far worse error: declaring defeat while the retry
   * that would have succeeded is still scheduled.
   *
   * Best-effort on purpose. This runs after the job has already been failed durably, and the
   * durable job row is the primary evidence; throwing here would lose the reconciliation outcome
   * the caller is about to return, to report a secondary bookkeeping failure.
   */
  private async abandonIfDeadLettered(
    jobState: "retry_wait" | "dead_letter",
    authority: RecordingAuthority,
    orgId: string,
    callId: string,
    failure: { code: string; message: string },
  ): Promise<void> {
    if (jobState !== "dead_letter") return;
    try {
      await this.coordinator.abandonArtifact(authority, {
        orgId,
        callId,
        failureCode: failure.code,
        failureMessage: failure.message,
      });
    } catch {
      /**
       * Deliberately swallowed. Two cases reach here and neither should lose the reconciliation
       * outcome the caller is about to return:
       *
       *   RECORDING_EXECUTION_LEASE_LIVE -- a live worker owns the Call, so it is still a
       *   durable actor and the artifact is right to stay non-terminal. The fence refusing is
       *   the correct answer, not an error.
       *
       *   anything else -- the durable job row is already the primary, inspectable evidence;
       *   throwing here would replace it with a secondary bookkeeping failure.
       */
    }
  }

  private async readContext(
    orgId: string,
    callId: string,
  ): Promise<{ liveWorker: boolean; terminal: boolean } | null> {
    return this.database.db.transaction(async (tx) => {
      const [call] = await tx.select().from(calls)
        .where(and(eq(calls.orgId, orgId), eq(calls.id, callId))).limit(1);
      if (!call) return null;
      const [session] = await tx.select().from(runtimeSessions)
        .where(and(eq(runtimeSessions.orgId, orgId), eq(runtimeSessions.callId, callId))).limit(1);
      if (!session) return null;
      const now = await databaseAuthorityNow(tx);
      return {
        liveWorker: hasLiveExecutionLease(session, now),
        terminal: call.status === "ended" || session.state === "ended" || session.state === "failed",
      };
    });
  }
}
