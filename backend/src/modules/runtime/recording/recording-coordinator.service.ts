import { Inject, Injectable } from "@nestjs/common";
import { and, asc, eq } from "drizzle-orm";
import { callRecordingConvergenceKey, lockTextKeys } from "../../../common/db/advisory-lock.js";
import { databaseAuthorityNow } from "../../../common/db/authority-time.js";
import { Database } from "../../../common/db/database.js";
import { callArtifacts, callRecordingSegments, runtimeSessions } from "../../../common/db/schema.js";
import { ApiError, Errors } from "../../../common/errors/api-error.js";
import { sanitizeDiagnosticMessage } from "../../../common/security/diagnostics.js";
import {
  assertLiveExecutionOwner,
  hasLiveExecutionLease,
  validateExecutionAuthority,
  validateExecutionOwner,
  type RuntimeExecutionAuthority,
} from "../runtime-execution-fence.js";
import {
  deriveCallArtifactId,
  deriveRecordingOperationKey,
  deriveRecordingSegmentId,
} from "./recording-identity.js";
import type { EffectiveRecordingPlan } from "./recording-plan.js";
import {
  RUNTIME_RECORDING_PROVIDER,
  type RecordingOperationStatus,
  type RuntimeRecordingProvider,
} from "./recording-provider.js";
import {
  canTransitionArtifact,
  canTransitionSegment,
  isRecordingSegmentOpen,
  type CallArtifactState,
  type RecordingSegmentState,
} from "./recording-state-machine.js";
import {
  RECORDING_STORAGE,
  type RecordingStorage,
  type RecordingStorageTarget,
} from "./recording-storage.js";

type SegmentRow = typeof callRecordingSegments.$inferSelect;
type ArtifactRow = typeof callArtifacts.$inferSelect;
type SessionRow = typeof runtimeSessions.$inferSelect;

/**
 * Who is allowed to move a recording segment.
 *
 * Exactly two authorities exist, and they are mutually exclusive by construction: the live
 * worker holds the execution lease, and the reconciler may act ONLY when no live lease exists.
 * If both could act at once, both could decide to start the same segment -- so the negation is
 * the fence, and it is evaluated inside the same transaction as the write it authorises.
 */
export type RecordingAuthority =
  | ({ readonly kind: "execution" } & RuntimeExecutionAuthority)
  | { readonly kind: "reconciler"; readonly workerId: string; readonly jobId: string };

export type RecordingConvergenceAction =
  | "none"
  | "planned"
  | "started"
  | "adopted"
  | "stop_requested"
  | "finalized"
  | "failed"
  | "abandoned"
  | "cancelled"
  | "closed"
  | "deferred";

export type RecordingConvergenceResult = {
  readonly artifactId: string;
  readonly desiredCapture: boolean;
  readonly artifactState: CallArtifactState;
  readonly segmentState: RecordingSegmentState | null;
  /** What this pass actually did. `none` means the three states already agreed. */
  readonly action: RecordingConvergenceAction;
  /**
   * True when the durable state matches the desired state: a segment is `active` when
   * recording is wanted, or nothing is open when it is not.
   */
  readonly settled: boolean;
  readonly detail?: string;
};

/**
 * How long a segment must sit in `starting`/`stopping` before an `absent` answer from the
 * provider is trusted.
 *
 * A recorder that has accepted a start request may not list it immediately. Believing an early
 * `absent` would mark a live recording failed and start a second one over the same
 * conversation -- the exact duplicate this whole design exists to prevent. Waiting costs a
 * reconciliation pass; not waiting costs correctness.
 */
export const PROVIDER_SETTLING_MS = 15_000;

const MAX_START_ATTEMPTS = 5;
const MAX_STOP_ATTEMPTS = 5;

/**
 * How many segments may fail back to back before the coordinator stops replacing them.
 *
 * A failed segment is normally replaced, because a transient recorder failure mid-call should
 * not silently end recording. But a PERMANENTLY broken recorder would then mint a fresh
 * segment on every pass for the whole length of the Call -- thousands of rows, thousands of
 * provider calls, and a `next_segment_sequence` marching toward its ceiling. Consecutive
 * failures are the right thing to count rather than total segments, because a long Call that
 * legitimately pauses and resumes many times is healthy and must not be penalised for it.
 */
const MAX_CONSECUTIVE_SEGMENT_FAILURES = 3;

/**
 * Converges three independently-true things:
 *
 *   desired  -- what the admitted Call policy asks for
 *   observed -- what the provider actually has
 *   durable  -- what PostgreSQL says happened
 *
 * They are never assumed equal. Every provider call happens OUTSIDE a database transaction --
 * holding one across a network round trip would pin a row lock for the length of a provider
 * timeout -- so each pass commits an intent, performs I/O, then commits the outcome. A crash
 * between those two commits is a normal, expected state, not an error, and is exactly what
 * the `starting` and `stopping` states exist to represent.
 */
@Injectable()
export class RecordingCoordinatorService {
  constructor(
    private readonly database: Database,
    @Inject(RUNTIME_RECORDING_PROVIDER) private readonly provider: RuntimeRecordingProvider,
    @Inject(RECORDING_STORAGE) private readonly storage: RecordingStorage,
  ) {}

  /**
   * Create the durable artifact for a Call, once, from the ADMITTED plan.
   *
   * The id is derived rather than minted, so a worker that crashed after this insert
   * recomputes the same id and finds the row instead of creating a rival one. Idempotent by
   * primary key: a second call is a no-op and does not overwrite the frozen policy the first
   * captured.
   */
  async ensureArtifact(input: {
    orgId: string;
    callId: string;
    plan: EffectiveRecordingPlan;
  }): Promise<{ artifactId: string; desiredCapture: boolean; created: boolean }> {
    const artifactId = deriveCallArtifactId({ orgId: input.orgId, callId: input.callId, kind: "recording" });
    const inserted = await this.database.db.insert(callArtifacts).values({
      id: artifactId,
      orgId: input.orgId,
      callId: input.callId,
      kind: "recording",
      desiredCapture: input.plan.recordingEnabled,
      admittedPlan: {
        recordingEnabled: input.plan.recordingEnabled,
        format: input.plan.format,
        evidence: input.plan.evidence,
      },
      // Recorded from the configured sink so an operator can see which profile a historical
      // Call was pointed at, even after the deployment's storage configuration changes.
      storageProfile: this.storage.profile,
    }).onConflictDoNothing({ target: callArtifacts.id }).returning({ id: callArtifacts.id });

    if (inserted.length > 0) {
      return { artifactId, desiredCapture: input.plan.recordingEnabled, created: true };
    }
    const [existing] = await this.database.db.select().from(callArtifacts)
      .where(and(eq(callArtifacts.orgId, input.orgId), eq(callArtifacts.id, artifactId))).limit(1);
    if (!existing) throw Errors.conflict("CALL_ARTIFACT_CONFLICT", "The Call artifact could not be established.");
    return { artifactId, desiredCapture: existing.desiredCapture, created: false };
  }

  /**
   * One convergence pass: at most one provider action, then return.
   *
   * Single-stepping is deliberate. It keeps each step independently retryable and makes a
   * partially-applied pass indistinguishable from a crash -- which recovery already handles,
   * so there is no second recovery path to get wrong.
   */
  async convergeOnce(
    authority: RecordingAuthority,
    input: { orgId: string; callId: string; desiredCapture?: boolean },
  ): Promise<RecordingConvergenceResult> {
    const plan = await this.planAction(authority, input);
    if (plan.kind === "resolved") return plan.result;
    return this.applyAction(authority, plan);
  }

  /**
   * Drive convergence to a fixed point, bounded.
   *
   * The bound is not defensive decoration: a provider answering inconsistently must not spin
   * here while a caller waits. When the budget runs out the caller is told the state is
   * unsettled, never that it succeeded.
   */
  async converge(
    authority: RecordingAuthority,
    input: { orgId: string; callId: string; desiredCapture?: boolean; maxPasses?: number },
  ): Promise<RecordingConvergenceResult> {
    const maxPasses = Math.max(1, Math.min(16, input.maxPasses ?? 6));
    let last: RecordingConvergenceResult | null = null;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      last = await this.convergeOnce(authority, input);
      if (last.settled || last.action === "none" || last.action === "deferred") return last;
    }
    return last!;
  }

  /**
   * The Call is over: withdraw the desire to record, converge, then close the artifact.
   *
   * Reached from the worker's terminalization path and, when that worker never got there, from
   * the reconciler. Both produce the same durable outcome, which is the point of modelling
   * desire separately from observation.
   */
  async finalizeCall(
    authority: RecordingAuthority,
    input: { orgId: string; callId: string; maxPasses?: number },
  ): Promise<RecordingConvergenceResult> {
    const converged = await this.converge(authority, { ...input, desiredCapture: false });
    if (!converged.settled) return converged;
    return this.closeArtifact(authority, input);
  }

  /** Read-only view of the durable truth. No authority required; it changes nothing. */
  async describeArtifact(input: { orgId: string; callId: string }): Promise<{
    artifact: ArtifactRow;
    segments: SegmentRow[];
  } | null> {
    const [artifact] = await this.database.db.select().from(callArtifacts).where(and(
      eq(callArtifacts.orgId, input.orgId),
      eq(callArtifacts.callId, input.callId),
      eq(callArtifacts.kind, "recording"),
    )).limit(1);
    if (!artifact) return null;
    const segments = await this.database.db.select().from(callRecordingSegments).where(and(
      eq(callRecordingSegments.orgId, input.orgId),
      eq(callRecordingSegments.artifactId, artifact.id),
    )).orderBy(asc(callRecordingSegments.sequence));
    return { artifact, segments };
  }

  // --- planning: decide one action and commit the intent for it -----------------------

  private async planAction(
    authority: RecordingAuthority,
    input: { orgId: string; callId: string; desiredCapture?: boolean },
  ): Promise<PlannedAction> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [callRecordingConvergenceKey(input.orgId, input.callId)]);
      const now = await databaseAuthorityNow(tx);
      const session = await this.authorize(tx, authority, input, now);
      const artifact = await this.lockArtifact(tx, input.orgId, input.callId);

      /**
       * The DESIRED side. The artifact's own flag is frozen admitted policy and can only ever
       * be NARROWED at runtime: ending a Call can stop recording, but nothing at runtime can
       * start recording a Call that was admitted with recording off.
       */
      const desired = artifact.desiredCapture && (input.desiredCapture ?? true);
      const openSegment = await this.findOpenSegment(tx, artifact);

      if (!openSegment) {
        if (!desired) return this.resolved(artifact, null, "none", true);
        if (await this.failureBudgetExhausted(tx, artifact)) {
          // Stop replacing segments and say so. Reporting this as settled is deliberate: the
          // durable state is as converged as it is going to get, and looping instead would
          // hammer a recorder that has already failed every time it was asked.
          await tx.update(callArtifacts).set({
            failureCode: "recording_segment_failure_budget_exhausted",
            failureMessage: "Consecutive recording segments failed; no further segments will be started.",
            updatedAt: now,
          }).where(eq(callArtifacts.id, artifact.id));
          return this.resolved(artifact, null, "failed", true, "recording_segment_failure_budget_exhausted");
        }
        // A new segment is committed as `planned` BEFORE the provider is contacted, so the
        // durable record always distinguishes "we have not asked yet" from "we asked and do
        // not know the answer". The partial unique index guarantees only one can exist.
        const planned = await this.planSegment(tx, artifact, authority, now);
        return this.resolved(artifact, planned, "planned", false);
      }

      const state = openSegment.state as RecordingSegmentState;
      const base = { artifact, segment: openSegment, session, desired };

      if (state === "planned") {
        if (!desired) {
          // The provider was never contacted, so nothing external can exist. Safe to cancel.
          const cancelled = await this.transition(tx, openSegment, "cancelled", authority, now, {
            endedAt: now,
            failureCode: "recording_no_longer_desired",
          });
          await this.syncArtifactRollup(tx, artifact, now);
          return this.resolved(artifact, cancelled, "cancelled", true);
        }
        if (openSegment.startAttempts >= MAX_START_ATTEMPTS) {
          const failed = await this.transition(tx, openSegment, "failed", authority, now, {
            endedAt: now,
            failureCode: "recording_start_attempts_exhausted",
            failureMessage: "The recording start budget was exhausted.",
          });
          await this.syncArtifactRollup(tx, artifact, now);
          return this.resolved(artifact, failed, "failed", false, "recording_start_attempts_exhausted");
        }
        // Commit `starting` BEFORE the provider call. From here on an external operation may
        // exist, and the durable record says so rather than pretending otherwise.
        const starting = await this.transition(tx, openSegment, "starting", authority, now, {
          startAttempts: openSegment.startAttempts + 1,
        });
        return { kind: "start", ...base, segment: starting };
      }

      if (state === "starting") {
        // Whether the provider received the start is unknown. Ask it, by logical key.
        return { kind: "resolve_start", ...base, now };
      }

      if (state === "active") {
        if (desired) return this.resolved(artifact, openSegment, "none", true);
        if (openSegment.stopAttempts >= MAX_STOP_ATTEMPTS) {
          const failed = await this.transition(tx, openSegment, "failed", authority, now, {
            endedAt: now,
            failureCode: "recording_stop_attempts_exhausted",
            failureMessage: "The recording stop budget was exhausted.",
          });
          await this.syncArtifactRollup(tx, artifact, now);
          return this.resolved(artifact, failed, "failed", false, "recording_stop_attempts_exhausted");
        }
        const stopping = await this.transition(tx, openSegment, "stopping", authority, now, {
          stopRequestedAt: openSegment.stopRequestedAt ?? now,
          stopAttempts: openSegment.stopAttempts + 1,
        });
        await this.syncArtifactRollup(tx, artifact, now);
        return { kind: "stop", ...base, segment: stopping };
      }

      // `stopping`: the stop may or may not have reached the provider.
      return { kind: "resolve_stop", ...base, now };
    });
  }

  private async planSegment(
    tx: any,
    artifact: ArtifactRow,
    authority: RecordingAuthority,
    now: Date,
  ): Promise<SegmentRow> {
    const sequence = artifact.nextSegmentSequence;
    const segmentId = deriveRecordingSegmentId({
      orgId: artifact.orgId,
      callId: artifact.callId,
      artifactId: artifact.id,
      sequence,
    });
    const [segment] = await tx.insert(callRecordingSegments).values({
      id: segmentId,
      orgId: artifact.orgId,
      callId: artifact.callId,
      artifactId: artifact.id,
      sequence,
      operationKey: deriveRecordingOperationKey(segmentId),
      provider: this.provider.provider,
      ownerWorkerId: authority.workerId,
      ownerExecutionAttempt: authority.kind === "execution" ? authority.attempt : null,
      requestedAt: now,
    }).returning();
    // Monotonic by database constraint. A counter that could go backwards would re-mint an
    // identity that has already been handed to a provider.
    await tx.update(callArtifacts).set({ nextSegmentSequence: sequence + 1, updatedAt: now })
      .where(eq(callArtifacts.id, artifact.id));
    return segment as SegmentRow;
  }

  // --- provider I/O, performed with no transaction open -------------------------------

  private async applyAction(
    authority: RecordingAuthority,
    plan: Exclude<PlannedAction, { kind: "resolved" }>,
  ): Promise<RecordingConvergenceResult> {
    switch (plan.kind) {
      case "start":
        return this.applyStart(authority, plan);
      case "stop":
        return this.applyStop(authority, plan);
      case "resolve_start":
        return this.applyResolveStart(authority, plan);
      case "resolve_stop":
        return this.applyResolveStop(authority, plan);
    }
  }

  private async applyStart(
    authority: RecordingAuthority,
    plan: Extract<PlannedAction, { kind: "start" }>,
  ): Promise<RecordingConvergenceResult> {
    let target: RecordingStorageTarget;
    try {
      target = await this.storage.allocateSegmentTarget({
        organizationId: plan.segment.orgId,
        callId: plan.segment.callId,
        segmentId: plan.segment.id,
        operationKey: plan.segment.operationKey,
        format: "ogg",
      });
    } catch (error) {
      // No physical destination means nothing was started, but the segment still stays in
      // `starting`: only `describe` may conclude that nothing exists, and only after the
      // settling window. A deployment with no storage sink parks here, visibly.
      return this.recordProviderFailure(authority, plan, "recording_storage_unavailable", error);
    }

    try {
      const started = await this.provider.start({
        operationKey: plan.segment.operationKey,
        orgId: plan.segment.orgId,
        callId: plan.segment.callId,
        artifactId: plan.segment.artifactId,
        segmentId: plan.segment.id,
        sequence: plan.segment.sequence,
        room: { provider: plan.session.provider, name: plan.session.providerRoomName },
        format: "ogg",
        target,
      });
      return this.commitStarted(authority, plan, started.providerOperationId, target, false);
    } catch (error) {
      // The start MAY still have taken effect. Leaving the segment in `starting` rather than
      // failing it is the whole point: the next pass asks the provider what really happened.
      return this.recordProviderFailure(authority, plan, "recording_start_failed", error);
    }
  }

  private async applyStop(
    authority: RecordingAuthority,
    plan: Extract<PlannedAction, { kind: "stop" }>,
  ): Promise<RecordingConvergenceResult> {
    const providerOperationId = plan.segment.providerOperationId;
    if (!providerOperationId) {
      // Unreachable through the state machine -- `stopping` requires the identity -- so this
      // means the row was corrupted underneath us. Refuse rather than guess.
      throw Errors.conflict(
        "RECORDING_SEGMENT_IDENTITY_MISSING",
        "A stopping recording segment has no provider operation identity.",
      );
    }
    try {
      await this.provider.stop({ operationKey: plan.segment.operationKey, providerOperationId });
    } catch (error) {
      return this.recordProviderFailure(authority, plan, "recording_stop_failed", error);
    }
    // The stop was accepted. Whether the operation has actually finished is a different
    // question, and `describe` answers it on the next pass.
    return this.snapshotResult(plan.artifact, plan.desired, "stop_requested");
  }

  private async applyResolveStart(
    authority: RecordingAuthority,
    plan: Extract<PlannedAction, { kind: "resolve_start" }>,
  ): Promise<RecordingConvergenceResult> {
    let observed: RecordingOperationStatus;
    try {
      observed = await this.describe(plan);
    } catch (error) {
      return this.recordProviderFailure(authority, plan, "recording_describe_failed", error);
    }

    switch (observed.state) {
      case "running":
        // ADOPTION -- the crash window closes here. The operation this segment's key names
        // already exists, so it is bound to this segment instead of a second one being started.
        return this.commitStarted(authority, plan, observed.providerOperationId, null, true);
      case "complete":
        return this.commitFinalized(authority, plan, observed, true);
      case "failed":
        return this.commitSegmentFailure(authority, plan, "recording_provider_failed", observed.message);
      case "absent": {
        if (this.withinSettlingWindow(plan.segment, plan.now)) {
          return this.snapshotResult(plan.artifact, plan.desired, "deferred", "provider_start_not_yet_settled");
        }
        // A definite answer, after the settling window: the provider never took it. The
        // segment cannot return to `planned` -- that would erase the fact that we asked -- so
        // it fails, and the next pass plans a fresh sequence.
        return this.commitSegmentFailure(
          authority,
          plan,
          "recording_start_not_accepted",
          "The provider has no operation for this segment.",
        );
      }
    }
  }

  private async applyResolveStop(
    authority: RecordingAuthority,
    plan: Extract<PlannedAction, { kind: "resolve_stop" }>,
  ): Promise<RecordingConvergenceResult> {
    let observed: RecordingOperationStatus;
    try {
      observed = await this.describe(plan);
    } catch (error) {
      return this.recordProviderFailure(authority, plan, "recording_describe_failed", error);
    }

    switch (observed.state) {
      case "complete":
        return this.commitFinalized(authority, plan, observed, false);
      case "running": {
        if (plan.segment.stopAttempts >= MAX_STOP_ATTEMPTS) {
          return this.commitSegmentFailure(
            authority,
            plan,
            "recording_stop_attempts_exhausted",
            "The provider still reports a running operation after the stop budget was exhausted.",
          );
        }
        const providerOperationId = plan.segment.providerOperationId ?? observed.providerOperationId;
        try {
          await this.provider.stop({ operationKey: plan.segment.operationKey, providerOperationId });
        } catch (error) {
          return this.recordProviderFailure(authority, plan, "recording_stop_failed", error);
        }
        await this.bumpStopAttempts(plan.segment);
        return this.snapshotResult(plan.artifact, plan.desired, "stop_requested");
      }
      case "failed":
        return this.commitSegmentFailure(authority, plan, "recording_provider_failed", observed.message);
      case "absent": {
        if (this.withinSettlingWindow(plan.segment, plan.now)) {
          return this.snapshotResult(plan.artifact, plan.desired, "deferred", "provider_stop_not_yet_settled");
        }
        // The provider has forgotten an operation it certainly once had. Claiming `finalized`
        // would assert a recording exists; `abandoned` records the truth, which is that the
        // outcome is unknown and no longer discoverable.
        return this.commitAbandoned(authority, plan, "recording_provider_operation_vanished");
      }
    }
  }

  private async describe(plan: SegmentPlan): Promise<RecordingOperationStatus> {
    return this.provider.describe({
      operationKey: plan.segment.operationKey,
      providerOperationId: plan.segment.providerOperationId,
      room: { provider: plan.session.provider, name: plan.session.providerRoomName },
    });
  }

  /**
   * Measured against database authority time, not the process clock, so a worker with a skewed
   * clock cannot shorten the window and start a duplicate recording.
   */
  private withinSettlingWindow(segment: SegmentRow, now: Date): boolean {
    return now.getTime() - segment.updatedAt.getTime() < PROVIDER_SETTLING_MS;
  }

  // --- durable commits ----------------------------------------------------------------

  private async commitStarted(
    authority: RecordingAuthority,
    plan: SegmentPlan,
    providerOperationId: string,
    target: RecordingStorageTarget | null,
    adopted: boolean,
  ): Promise<RecordingConvergenceResult> {
    return this.commit(authority, plan, async (tx, current, now) => {
      if (!canTransitionSegment(current.state as RecordingSegmentState, "active")) return "none";
      await this.transition(tx, current, "active", authority, now, {
        // Never repointed: the database refuses it, and a rewritten identity would let a later
        // write silently retarget a different live recorder.
        providerOperationId: current.providerOperationId ?? providerOperationId,
        adopted: current.adopted || adopted,
        startedAt: current.startedAt ?? now,
        ...(target ? { storageTarget: safeStorageTarget(target) } : {}),
      });
      return adopted ? "adopted" : "started";
    });
  }

  private async commitFinalized(
    authority: RecordingAuthority,
    plan: SegmentPlan,
    observed: Extract<RecordingOperationStatus, { state: "complete" }>,
    adopted: boolean,
  ): Promise<RecordingConvergenceResult> {
    return this.commit(authority, plan, async (tx, current, now) => {
      if (!canTransitionSegment(current.state as RecordingSegmentState, "finalized")) return "none";
      await this.transition(tx, current, "finalized", authority, now, {
        providerOperationId: current.providerOperationId ?? observed.providerOperationId,
        adopted: current.adopted || adopted,
        startedAt: current.startedAt ?? now,
        endedAt: now,
        ...(typeof observed.durationMs === "number" && observed.durationMs >= 0
          ? { durationMs: Math.round(observed.durationMs) }
          : {}),
      });
      return "finalized";
    });
  }

  private async commitSegmentFailure(
    authority: RecordingAuthority,
    plan: SegmentPlan,
    code: string,
    message: string,
  ): Promise<RecordingConvergenceResult> {
    return this.commit(authority, plan, async (tx, current, now) => {
      if (!canTransitionSegment(current.state as RecordingSegmentState, "failed")) return "none";
      await this.transition(tx, current, "failed", authority, now, {
        endedAt: now,
        failureCode: code,
        failureMessage: sanitizeDiagnosticMessage(message, { fallback: code, limit: 1000 }),
      });
      return "failed";
    }, code);
  }

  private async commitAbandoned(
    authority: RecordingAuthority,
    plan: SegmentPlan,
    code: string,
  ): Promise<RecordingConvergenceResult> {
    return this.commit(authority, plan, async (tx, current, now) => {
      if (!canTransitionSegment(current.state as RecordingSegmentState, "abandoned")) return "none";
      await this.transition(tx, current, "abandoned", authority, now, {
        endedAt: now,
        failureCode: code,
        failureMessage: "The provider no longer reports this operation; its outcome is unknown.",
      });
      return "abandoned";
    }, code);
  }

  /**
   * A provider call threw. The segment keeps its state: what happened is unknown, and any state
   * change here would be a guess written down as fact. Only the failure evidence moves.
   */
  private async recordProviderFailure(
    authority: RecordingAuthority,
    plan: SegmentPlan,
    code: string,
    error: unknown,
  ): Promise<RecordingConvergenceResult> {
    return this.commit(authority, plan, async (tx, current, now) => {
      await tx.update(callRecordingSegments).set({
        failureCode: code,
        failureMessage: sanitizeDiagnosticMessage(error, { fallback: code, limit: 1000 }),
        updatedAt: now,
      }).where(eq(callRecordingSegments.id, current.id));
      return "deferred";
    }, code);
  }

  /**
   * The shared commit path: re-lock, re-authorize, apply, roll the artifact up, report.
   *
   * Authority is proved AGAIN here rather than assumed to have survived the provider round
   * trip. In that window the lease can expire and another worker can legitimately take over,
   * and a write authorised only by a stale pre-I/O check is exactly the unfenced write this
   * design exists to make impossible.
   */
  private async commit(
    authority: RecordingAuthority,
    plan: SegmentPlan,
    apply: (tx: any, current: SegmentRow, now: Date) => Promise<RecordingConvergenceAction>,
    detail?: string,
  ): Promise<RecordingConvergenceResult> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [callRecordingConvergenceKey(plan.artifact.orgId, plan.artifact.callId)]);
      const now = await databaseAuthorityNow(tx);
      await this.authorize(tx, authority, { orgId: plan.artifact.orgId, callId: plan.artifact.callId }, now);
      const [current] = await tx.select().from(callRecordingSegments).where(and(
        eq(callRecordingSegments.orgId, plan.segment.orgId),
        eq(callRecordingSegments.id, plan.segment.id),
      )).limit(1).for("update");
      if (!current) throw Errors.notFound("call_recording_segment");

      const action = await apply(tx, current as SegmentRow, now);
      const artifact = await this.lockArtifact(tx, plan.artifact.orgId, plan.artifact.callId);
      await this.syncArtifactRollup(tx, artifact, now);
      return this.buildResult(tx, artifact, plan.desired, action, detail);
    });
  }

  private async bumpStopAttempts(segment: SegmentRow): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      const [current] = await tx.select().from(callRecordingSegments).where(and(
        eq(callRecordingSegments.orgId, segment.orgId),
        eq(callRecordingSegments.id, segment.id),
      )).limit(1).for("update");
      if (!current || current.state !== "stopping") return;
      await tx.update(callRecordingSegments).set({
        stopAttempts: current.stopAttempts + 1,
        updatedAt: now,
      }).where(eq(callRecordingSegments.id, segment.id));
    });
  }

  /**
   * Record that no durable actor remains able to converge this artifact.
   *
   * `pending` and `recording` are claims about the FUTURE: they say something is still expected
   * to make progress. Once reconciliation has dead-lettered, that is no longer true, and an
   * artifact left non-terminal is lying to every reader -- an operator, a billing job, an export
   * -- about whether it is worth waiting for.
   *
   * Deliberately NOT `finalized`: no usable recording is being claimed to exist, and an artifact
   * that legitimately reached a terminal state already is left exactly as it is. This only
   * converts "still working on it" into "gave up, and here is why".
   *
   * Any still-open segment is moved to `abandoned` in the SAME transaction, which is both what
   * the state means -- its outcome is unknown, as opposed to `failed` which asserts it did not
   * work -- and what migration 0040 requires: its deferred trigger forbids a terminal artifact
   * above an unresolved segment, for `failed` exactly as for `finalized`. (Learned from the
   * database, which refused an earlier version of this method that left segments open.) Nothing
   * here contacts the provider: the recorder's real state is precisely what is unknown.
   */
  async abandonArtifact(
    authority: RecordingAuthority,
    input: { orgId: string; callId: string; failureCode: string; failureMessage: string },
  ): Promise<{ state: CallArtifactState; changed: boolean; abandonedSegments: number }> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [callRecordingConvergenceKey(input.orgId, input.callId)]);
      const now = await databaseAuthorityNow(tx);
      await this.authorize(tx, authority, input, now);
      const artifact = await this.lockArtifact(tx, input.orgId, input.callId);

      // Already terminal: a later abandonment must not overwrite the real outcome, or a
      // successful finalization racing a dead-letter would be rewritten as a failure.
      if (artifact.state === "finalized" || artifact.state === "failed") {
        return { state: artifact.state as CallArtifactState, changed: false, abandonedSegments: 0 };
      }
      if (!canTransitionArtifact(artifact.state as CallArtifactState, "failed")) {
        return { state: artifact.state as CallArtifactState, changed: false, abandonedSegments: 0 };
      }

      const segments = await this.readSegments(tx, artifact);
      let abandonedSegments = 0;
      for (const segment of segments) {
        if (!isRecordingSegmentOpen(segment.state as RecordingSegmentState)) continue;
        // `planned` has no `abandoned` edge -- nothing was ever started, so `cancelled` is the
        // truthful terminal state for it.
        const next: RecordingSegmentState =
          canTransitionSegment(segment.state as RecordingSegmentState, "abandoned") ? "abandoned" : "cancelled";
        if (!canTransitionSegment(segment.state as RecordingSegmentState, next)) continue;
        await this.transition(tx, segment, next, authority, now, {
          endedAt: now,
          failureCode: input.failureCode,
          failureMessage: input.failureMessage,
        });
        abandonedSegments += 1;
      }

      await tx.update(callArtifacts).set({
        state: "failed",
        finalizedAt: now,
        failureCode: input.failureCode,
        failureMessage: input.failureMessage,
        updatedAt: now,
      }).where(eq(callArtifacts.id, artifact.id));
      return { state: "failed", changed: true, abandonedSegments };
    });
  }

  /**
   * Close the artifact once nothing is open beneath it.
   *
   * The deferred constraint trigger in migration 0040 enforces the same rule at COMMIT, so an
   * artifact can never be finalized above an unresolved segment even if this code is wrong.
   */
  private async closeArtifact(
    authority: RecordingAuthority,
    input: { orgId: string; callId: string },
  ): Promise<RecordingConvergenceResult> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [callRecordingConvergenceKey(input.orgId, input.callId)]);
      const now = await databaseAuthorityNow(tx);
      await this.authorize(tx, authority, input, now);
      const artifact = await this.lockArtifact(tx, input.orgId, input.callId);

      const segments = await this.readSegments(tx, artifact);
      const open = segments.filter((row) => isRecordingSegmentOpen(row.state as RecordingSegmentState));
      if (open.length > 0) {
        return this.buildResult(tx, artifact, false, "deferred", "open_segment");
      }
      if (artifact.state === "finalized" || artifact.state === "failed") {
        return this.buildResult(tx, artifact, false, "none");
      }

      // An artifact whose Call asked for a recording but produced no usable segment is FAILED,
      // not finalized. Reporting "finalized, zero recordings" for a Call that was supposed to
      // be recorded would hide the failure behind a success.
      const usable = segments.some((row) => row.state === "finalized");
      const attempted = segments.some((row) => row.state !== "cancelled");
      const failed = artifact.desiredCapture && attempted && !usable;

      if (artifact.state !== "finalizing") {
        await tx.update(callArtifacts).set({ state: "finalizing", updatedAt: now })
          .where(eq(callArtifacts.id, artifact.id));
      }
      await tx.update(callArtifacts).set({
        state: failed ? "failed" : "finalized",
        finalizedAt: now,
        ...(failed
          ? {
              failureCode: "recording_produced_no_usable_segment",
              failureMessage: "Recording was requested but no segment reached a finalized state.",
            }
          : {}),
        updatedAt: now,
      }).where(eq(callArtifacts.id, artifact.id));

      const closed = await this.lockArtifact(tx, input.orgId, input.callId);
      return this.buildResult(tx, closed, false, "closed");
    });
  }

  /**
   * Roll the artifact up from its segments.
   *
   * `recording` means a segment is live; anything else non-terminal is `pending`. Crucially,
   * `recording -> pending` is how a pause is represented in a model that only has start and
   * stop: the segment ended, recording may still be desired, and the next pass plans the next
   * segment.
   */
  private async syncArtifactRollup(tx: any, artifact: ArtifactRow, now: Date): Promise<void> {
    if (artifact.state === "finalized" || artifact.state === "failed" || artifact.state === "finalizing") return;
    const segments = await this.readSegments(tx, artifact);
    const live = segments.some((row) => row.state === "active");
    const next: CallArtifactState = live ? "recording" : "pending";
    if (next === artifact.state) {
      await tx.update(callArtifacts).set({ updatedAt: now }).where(eq(callArtifacts.id, artifact.id));
      return;
    }
    await tx.update(callArtifacts).set({ state: next, updatedAt: now }).where(eq(callArtifacts.id, artifact.id));
  }

  // --- fencing ------------------------------------------------------------------------

  /**
   * Prove this caller may drive recording for this Call, inside the transaction that writes.
   *
   * A live worker proves it with its execution lease. The reconciler proves it by the ABSENCE
   * of one: if a live lease exists the reconciler is refused outright, because the worker
   * holding it may be mid-flight on the very operation the reconciler was about to repeat.
   */
  private async authorize(
    tx: any,
    authority: RecordingAuthority,
    input: { orgId: string; callId: string },
    now: Date,
  ): Promise<SessionRow> {
    const [session] = await tx.select().from(runtimeSessions).where(and(
      eq(runtimeSessions.orgId, input.orgId),
      eq(runtimeSessions.callId, input.callId),
    )).limit(1).for("update");
    if (!session) throw Errors.notFound("runtime_session");

    if (authority.kind === "execution") {
      validateExecutionAuthority(authority);
      if (session.id !== authority.sessionId) {
        throw new ApiError(409, "RUNTIME_EXECUTION_LEASE_STALE", "Runtime execution authority names a different session.");
      }
      assertLiveExecutionOwner(session as SessionRow, authority);
      return session as SessionRow;
    }

    validateExecutionOwner(authority.workerId, authority.jobId);
    if (hasLiveExecutionLease(session as SessionRow, now)) {
      throw new ApiError(
        409,
        "RECORDING_EXECUTION_LEASE_LIVE",
        "A live media worker owns this Call; the reconciler must not drive its recording.",
        {},
        true,
      );
    }
    return session as SessionRow;
  }

  // --- shared helpers -----------------------------------------------------------------

  private async lockArtifact(tx: any, orgId: string, callId: string): Promise<ArtifactRow> {
    const [artifact] = await tx.select().from(callArtifacts).where(and(
      eq(callArtifacts.orgId, orgId),
      eq(callArtifacts.callId, callId),
      eq(callArtifacts.kind, "recording"),
    )).limit(1).for("update");
    if (!artifact) throw Errors.notFound("call_artifact");
    return artifact as ArtifactRow;
  }

  private async readSegments(tx: any, artifact: ArtifactRow): Promise<SegmentRow[]> {
    return tx.select().from(callRecordingSegments).where(and(
      eq(callRecordingSegments.orgId, artifact.orgId),
      eq(callRecordingSegments.artifactId, artifact.id),
    )).orderBy(asc(callRecordingSegments.sequence));
  }

  /**
   * Counted from the tail, so one successful segment resets the budget. A Call that recorded
   * fine for twenty minutes and then hit a bad patch gets the same three chances as a fresh
   * one, which is the behaviour an operator would expect.
   */
  private async failureBudgetExhausted(tx: any, artifact: ArtifactRow): Promise<boolean> {
    const segments = await this.readSegments(tx, artifact);
    let consecutive = 0;
    for (let index = segments.length - 1; index >= 0; index -= 1) {
      const state = segments[index]!.state as RecordingSegmentState;
      if (state === "cancelled") continue;
      if (state === "failed" || state === "abandoned") {
        consecutive += 1;
        continue;
      }
      break;
    }
    return consecutive >= MAX_CONSECUTIVE_SEGMENT_FAILURES;
  }

  private async findOpenSegment(tx: any, artifact: ArtifactRow): Promise<SegmentRow | null> {
    const segments = await this.readSegments(tx, artifact);
    return segments.find((row) => isRecordingSegmentOpen(row.state as RecordingSegmentState)) ?? null;
  }

  private async transition(
    tx: any,
    segment: SegmentRow,
    next: RecordingSegmentState,
    authority: RecordingAuthority,
    now: Date,
    patch: Record<string, unknown> = {},
  ): Promise<SegmentRow> {
    const from = segment.state as RecordingSegmentState;
    if (!canTransitionSegment(from, next)) {
      // Refused in code before PostgreSQL refuses it, so a reconciler holding a stale view of
      // the world gets a precise error rather than a constraint violation it cannot interpret.
      throw Errors.conflict(
        "RECORDING_SEGMENT_TRANSITION_ILLEGAL",
        `A recording segment cannot move from ${from} to ${next}.`,
      );
    }
    const [updated] = await tx.update(callRecordingSegments).set({
      state: next,
      ownerWorkerId: authority.workerId,
      ownerExecutionAttempt: authority.kind === "execution" ? authority.attempt : null,
      updatedAt: now,
      ...patch,
    }).where(eq(callRecordingSegments.id, segment.id)).returning();
    if (!updated) throw new Error("A recording segment transition did not return a row.");
    return updated as SegmentRow;
  }

  private resolved(
    artifact: ArtifactRow,
    segment: SegmentRow | null,
    action: RecordingConvergenceAction,
    settled: boolean,
    detail?: string,
  ): PlannedAction {
    return {
      kind: "resolved",
      result: {
        artifactId: artifact.id,
        desiredCapture: artifact.desiredCapture,
        artifactState: artifact.state as CallArtifactState,
        segmentState: (segment?.state as RecordingSegmentState | undefined) ?? null,
        action,
        settled,
        ...(detail ? { detail } : {}),
      },
    };
  }

  /**
   * `settled` is computed from the durable state, never asserted by the code path that got
   * here. Recording is satisfied when a segment is `active`; not-recording is satisfied when
   * nothing is open.
   */
  private async buildResult(
    tx: any,
    artifact: ArtifactRow,
    desired: boolean,
    action: RecordingConvergenceAction,
    detail?: string,
  ): Promise<RecordingConvergenceResult> {
    const [fresh] = await tx.select().from(callArtifacts).where(eq(callArtifacts.id, artifact.id)).limit(1);
    const current = (fresh as ArtifactRow | undefined) ?? artifact;
    const open = await this.findOpenSegment(tx, current);
    const settled = desired ? open?.state === "active" : open === null;
    return {
      artifactId: current.id,
      desiredCapture: desired,
      artifactState: current.state as CallArtifactState,
      segmentState: (open?.state as RecordingSegmentState | undefined) ?? null,
      action,
      settled,
      ...(detail ? { detail } : {}),
    };
  }

  private async snapshotResult(
    artifact: ArtifactRow,
    desired: boolean,
    action: RecordingConvergenceAction,
    detail?: string,
  ): Promise<RecordingConvergenceResult> {
    return this.database.db.transaction(async (tx) =>
      this.buildResult(tx, artifact, desired, action, detail));
  }
}

/**
 * Only the safe half of the storage target is persisted. Credentials, endpoints and signed
 * URLs never reach this table, so a durable row can never become a place a secret leaks from.
 */
function safeStorageTarget(target: RecordingStorageTarget): Record<string, unknown> {
  return {
    storageProfile: target.storageProfile,
    objectKey: target.objectKey,
    contentType: target.contentType,
    format: target.format,
    targetRef: target.targetRef,
  };
}

type SegmentPlan = {
  artifact: ArtifactRow;
  segment: SegmentRow;
  session: SessionRow;
  desired: boolean;
  now?: Date;
};

type PlannedAction =
  | { kind: "resolved"; result: RecordingConvergenceResult }
  | ({ kind: "start" } & SegmentPlan)
  | ({ kind: "stop" } & SegmentPlan)
  | ({ kind: "resolve_start"; now: Date } & SegmentPlan)
  | ({ kind: "resolve_stop"; now: Date } & SegmentPlan);
