import { Injectable, Logger } from "@nestjs/common";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import {
  auditEvents,
  callConcurrencyLeases,
  callDispatchAttempts,
  callDispatchJobs,
  callRuntimeResolutions,
  calls,
  organizationConcurrencyLimits,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { constantTimeEqual, randomToken, sha256Hex } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { AssistantRuntimeResolver } from "../assistants/assistant-runtime-resolver.service.js";
import { normalizeTransientSquadForAdmission } from "../runtime/runtime-squad-resolution.service.js";
import { CallSquadUniverseService } from "./call-squad-universe.service.js";
import { StructuredOutputSchedulingService } from "../structured-outputs/structured-output-scheduling.service.js";
import { CallService } from "./call.service.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import type { OrganizationScopedEventType } from "../../common/events/event-catalog.js";

const DEFAULT_LEASE_MS = 30_000;
const MAX_LEASE_EXTENSION_MS = 5 * 60_000;
const DEFAULT_CANDIDATE_ORGS = 32;
const FAILURE_MESSAGE_LIMIT = 1000;

type DispatchJobRow = typeof callDispatchJobs.$inferSelect;
type DispatchAttemptRow = typeof callDispatchAttempts.$inferSelect;
type ConcurrencyLeaseRow = typeof callConcurrencyLeases.$inferSelect;
type CallRow = typeof calls.$inferSelect;

const WORKER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const LEASE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function containsAsciiControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
}


export type ClaimFaultPoint =
  | "after_runtime_resolution"
  | "after_call_transition"
  | "after_attempt_insert"
  | "after_job_lease_update"
  | "before_capacity_lease_insert"
  | "after_capacity_lease_insert"
  | "after_attempt_expiration"
  | "after_job_mutation"
  | "after_retry_calculation"
  // Capacity release and its organization counter decrement commit in the same trigger-driven
  // UPDATE (see releaseLeaseTx / enforce_call_concurrency_lease), so there is no separate
  // application-level point between them to inject a fault at.
  | "after_capacity_release"
  | "before_recovery_commit";

export class DispatchClaimFaultInjectedError extends Error {
  constructor(readonly point: ClaimFaultPoint) {
    super(`Injected dispatcher claim fault at ${point}.`);
    this.name = "DispatchClaimFaultInjectedError";
  }
}

type ClaimAdmissionOutcome =
  | { kind: "claimed"; claim: DispatchClaim }
  | { kind: "organization_saturated" }
  | { kind: "fairness_candidate_skipped" }
  | { kind: "schedule_expired_before_admission" }
  | { kind: "runtime_resolution_failure_before_admission" };

export type DispatchClaim = {
  orgId: string;
  callId: string;
  jobId: string;
  attemptId: string;
  attempt: number;
  leaseToken: string;
  leaseExpiresAt: string;
  providerIdempotencyKey: string;
  runtime: {
    assistantVersionId: string;
    assistantVersion: string;
    /**
     * Mirrors the durable provenance record. The selection fields are optional because rows
     * written before migration 0054 do not carry them and that history is never rewritten.
     */
    toolVersions: Array<{
      toolId: string;
      toolVersionId: string;
      toolVersion: string;
      selectionMode?: "latest" | "pinned";
      requestedVersion?: string | null;
      configHash?: string;
      route?: { destination: "tool" | "assistant_runtime_server" | "phone_number_server"; urlHash: string };
    }>;
  };
};

export function sanitizeDispatchFailureMessage(input: unknown): string {
  return sanitizeDiagnosticMessage(input, { fallback: "dispatch failed", limit: FAILURE_MESSAGE_LIMIT });
}

export function sanitizeDispatchFailureCode(input: unknown): string {
  const normalized = String(input ?? "dispatch_failure").trim().replace(/[^A-Za-z0-9._:-]+/g, "_").slice(0, 128);
  return normalized || "dispatch_failure";
}

export function computeRetryDelayMs(
  attempt: number,
  options: { baseMs?: number; maxMs?: number; jitterRatio?: number; random?: () => number } = {},
): number {
  const baseMs = options.baseMs ?? 1_000;
  const maxMs = options.maxMs ?? 60_000;
  const jitterRatio = options.jitterRatio ?? 0.2;
  const random = options.random ?? Math.random;
  const exponent = Math.max(0, Math.min(30, attempt - 1));
  const bounded = Math.min(maxMs, baseMs * 2 ** exponent);
  const jitter = bounded * jitterRatio * ((random() * 2) - 1);
  return Math.min(maxMs, Math.max(0, Math.round(bounded + jitter)));
}

@Injectable()
export class CallDispatcherService {
  private readonly logger = new Logger(CallDispatcherService.name);

  constructor(
    private readonly database: Database,
    private readonly assistantRuntime: AssistantRuntimeResolver,
    private readonly callService: CallService,
    private readonly squadUniverse: CallSquadUniverseService,
    private readonly structuredOutputScheduling: StructuredOutputSchedulingService,
  ) {}

  async claimNext(
    workerIdRaw: string,
    options: { now?: Date; leaseMs?: number; candidateOrganizations?: number; faultAt?: ClaimFaultPoint } = {},
  ): Promise<DispatchClaim | null> {
    const workerId = this.validateWorkerId(workerIdRaw);
    const requestedNow = options.now ?? new Date();
    const leaseMs = this.validateLeaseMs(options.leaseMs ?? DEFAULT_LEASE_MS);
    if (!Number.isFinite(requestedNow.getTime())) throw Errors.validation({ now: "now must be a valid timestamp." });
    const candidateLimit = this.validateCandidateOrganizations(options.candidateOrganizations ?? DEFAULT_CANDIDATE_ORGS);

    const candidates = await this.database.client`
      WITH authority AS MATERIALIZED (
        SELECT clock_timestamp() AS now
      ), eligible_organizations AS MATERIALIZED (
        SELECT
          j.org_id,
          min(GREATEST(j.next_eligible_at, COALESCE(c.schedule_earliest_at, j.next_eligible_at))) AS effective_eligible_at
        FROM call_dispatch_jobs j
        JOIN calls c ON c.id = j.call_id AND c.org_id = j.org_id
        CROSS JOIN authority
        WHERE j.state IN ('pending', 'retry_wait')
          AND j.attempt_count < j.max_attempts
          AND c.status IN ('scheduled', 'queued')
          AND c.type <> 'inboundPhoneCall'
          AND (c.schedule_earliest_at IS NULL OR c.schedule_earliest_at <= authority.now)
          AND (
            j.next_eligible_at <= authority.now
            OR (c.schedule_latest_at IS NOT NULL AND c.schedule_latest_at < authority.now)
          )
        GROUP BY j.org_id
      )
      SELECT eligible.org_id
      FROM eligible_organizations eligible
      JOIN organization_concurrency_limits l ON l.org_id = eligible.org_id
      ORDER BY
        l.last_dispatch_turn ASC,
        eligible.effective_eligible_at ASC,
        eligible.org_id ASC
      LIMIT ${candidateLimit}
    ` as unknown as Array<{ org_id: string }>;

    if (candidates.length === 0) {
      this.logAdmissionOutcome("no_eligible_work", candidateLimit);
      return null;
    }

    for (const candidate of candidates) {
      let outcome: ClaimAdmissionOutcome;
      try {
        // The transaction promise resolves only after COMMIT. A returned claim therefore never
        // describes uncommitted runtime/attempt/job/capacity state.
        outcome = await this.tryClaimOrganization(candidate.org_id, workerId, leaseMs, options.faultAt);
      } catch (error) {
        this.logAdmissionOutcome("claim_transaction_rollback", candidateLimit);
        throw error;
      }

      if (outcome.kind === "claimed") {
        this.logAdmissionOutcome("claim_success", candidateLimit);
        return outcome.claim;
      }
      if (outcome.kind === "organization_saturated") {
        this.logAdmissionOutcome("organization_saturated", candidateLimit);
        this.logAdmissionOutcome("fairness_candidate_skipped", candidateLimit);
      } else {
        this.logAdmissionOutcome(outcome.kind, candidateLimit);
      }
    }

    this.logAdmissionOutcome("no_eligible_work", candidateLimit);
    return null;
  }

  async heartbeat(orgId: string, jobId: string, leaseToken: string, extensionMs = DEFAULT_LEASE_MS, now = new Date()): Promise<{ leaseExpiresAt: string }> {
    const extension = this.validateLeaseMs(extensionMs);
    if (!Number.isFinite(now.getTime())) throw Errors.validation({ now: "now must be a valid timestamp." });
    try {
      const result = await this.database.db.transaction(async (tx) => {
        const [job] = await tx.select().from(callDispatchJobs).where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1).for("update");
        if (!job) throw Errors.notFound("call_dispatch_job");
        const ownership = await this.lockOwnershipTx(tx, job, leaseToken);
        const authorityNow = ownership.authorityNow;
        const requested = new Date(authorityNow.getTime() + extension);
        const nextExpiry = requested > ownership.lease.expiresAt ? requested : ownership.lease.expiresAt;
        const nextHeartbeatAt = authorityNow > ownership.lease.lastHeartbeatAt ? authorityNow : ownership.lease.lastHeartbeatAt;
        const [lease] = await tx.update(callConcurrencyLeases).set({
          expiresAt: nextExpiry,
          lastHeartbeatAt: nextHeartbeatAt,
          updatedAt: nextHeartbeatAt,
        }).where(eq(callConcurrencyLeases.id, ownership.lease.id)).returning();
        if (!lease) throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher lease is no longer current.");
        await tx.update(callDispatchAttempts).set({
          leaseExpiresAt: nextExpiry,
          updatedAt: nextHeartbeatAt > ownership.attempt.updatedAt ? nextHeartbeatAt : ownership.attempt.updatedAt,
        }).where(eq(callDispatchAttempts.id, ownership.attempt.id));
        return { leaseExpiresAt: lease.expiresAt.toISOString() };
      });
      this.logDispatchEvent("heartbeat_extended");
      return result;
    } catch (error) {
      if (isPostgresConstraint(error, "23514", [
        "call_dispatch_attempts_expired_lease_renewal_chk",
        "call_concurrency_leases_expired_lease_renewal_chk",
      ])) {
        this.logDispatchEvent("heartbeat_stale_rejected");
        throw new ApiError(409, "DISPATCH_LEASE_EXPIRED", "The dispatcher lease expired before the heartbeat committed.");
      }
      if (error instanceof ApiError && error.code === "DISPATCH_LEASE_EXPIRED") {
        this.logDispatchEvent("heartbeat_stale_rejected");
      }
      throw error;
    }
  }

  async recordTransportDispatchIntent(orgId: string, jobId: string, leaseToken: string, now = new Date()): Promise<void> {
    if (!Number.isFinite(now.getTime())) throw Errors.validation({ now: "now must be a valid timestamp." });
    try {
      await this.database.db.transaction(async (tx) => {
        const [job] = await tx.select().from(callDispatchJobs).where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1).for("update");
        if (!job) throw Errors.notFound("call_dispatch_job");
        const ownership = await this.lockOwnershipTx(tx, job, leaseToken);
        if (ownership.attempt.transportDispatchAttemptedAt) return;
        await tx.update(callDispatchAttempts).set({
          transportDispatchAttemptedAt: ownership.authorityNow,
          updatedAt: ownership.authorityNow,
        }).where(eq(callDispatchAttempts.id, ownership.attempt.id));
      });
    } catch (error) {
      if (isPostgresConstraint(error, "23514", [
        "call_dispatch_attempts_transport_intent_immutable_chk",
        "call_dispatch_attempts_transport_intent_leased_chk",
      ])) {
        throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher lease is no longer in a state that accepts transport dispatch intent.");
      }
      throw error;
    }
  }

  async getPrecedingAttemptTransportState(orgId: string, jobId: string, sequence: number): Promise<{ transportDispatchAttempted: boolean; state: string } | null> {
    if (sequence <= 1) return null;
    const [row] = await this.database.db.select({
      state: callDispatchAttempts.state,
      transportDispatchAttemptedAt: callDispatchAttempts.transportDispatchAttemptedAt,
    }).from(callDispatchAttempts)
      .where(and(eq(callDispatchAttempts.orgId, orgId), eq(callDispatchAttempts.jobId, jobId), eq(callDispatchAttempts.sequence, sequence - 1)))
      .limit(1);
    if (!row) return null;
    return { transportDispatchAttempted: row.transportDispatchAttemptedAt !== null, state: row.state };
  }

  async acknowledgeDispatched(orgId: string, jobId: string, leaseToken: string, providerDispatchId?: string, now = new Date()): Promise<{ state: "dispatched"; providerDispatchId: string | null }> {
    const normalizedProviderDispatchId = providerDispatchId ?? null;
    if (normalizedProviderDispatchId !== null && (
      normalizedProviderDispatchId.length === 0
      || normalizedProviderDispatchId.length > 512
      || containsAsciiControlCharacter(normalizedProviderDispatchId)
    )) {
      throw Errors.validation({ providerDispatchId: "providerDispatchId must be 1-512 characters without control characters." });
    }
    return this.database.db.transaction(async (tx) => {
      const [job] = await tx.select().from(callDispatchJobs).where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1).for("update");
      if (!job) throw Errors.notFound("call_dispatch_job");
      const ownership = await this.lockOwnershipTx(tx, job, leaseToken);
      const authorityNow = ownership.authorityNow;

      if (job.state === "dispatched") {
        if (ownership.attempt.state !== "dispatched") throw new ApiError(409, "DISPATCH_STATE_CORRUPT", "Dispatch job and attempt state disagree.");
        // At-least-once acknowledgement replay is safe only for the exact payload that won the
        // first commit. Null is an authoritative value too: a later retry cannot silently attach
        // or remove a provider execution identity.
        if (normalizedProviderDispatchId !== ownership.attempt.providerDispatchId) {
          throw Errors.conflict("DISPATCH_ACK_CONFLICT", "The same lease already acknowledged a different provider dispatch id.");
        }
        return { state: "dispatched", providerDispatchId: ownership.attempt.providerDispatchId };
      }
      if (job.state !== "leased" || ownership.attempt.state !== "leased") {
        throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher lease is no longer claimable.");
      }

      await tx.update(callDispatchAttempts).set({
        state: "dispatched",
        providerDispatchId: normalizedProviderDispatchId,
        dispatchedAt: authorityNow,
        updatedAt: authorityNow,
      }).where(eq(callDispatchAttempts.id, ownership.attempt.id));
      await tx.update(callDispatchJobs).set({ state: "dispatched", dispatchedAt: authorityNow, updatedAt: authorityNow }).where(eq(callDispatchJobs.id, job.id));
      await this.appendDispatchEventTx(tx, orgId, "call.dispatch.acknowledged", job.callId, {
        jobId: job.id,
        attemptId: ownership.attempt.id,
        attempt: ownership.attempt.sequence,
      }, authorityNow);
      return { state: "dispatched", providerDispatchId: normalizedProviderDispatchId };
    });
  }

  async reportFailure(orgId: string, jobId: string, leaseToken: string, input: {
    code: string;
    message?: unknown;
    retryable: boolean;
  }, now = new Date()): Promise<{ state: "retry_wait" | "dead_letter"; nextEligibleAt?: string }> {
    const preliminary = await this.database.db.select({ callId: callDispatchJobs.callId }).from(callDispatchJobs)
      .where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1);
    if (!preliminary[0]) throw Errors.notFound("call_dispatch_job");
    const code = sanitizeDispatchFailureCode(input.code);
    const message = sanitizeDispatchFailureMessage(input.message ?? code);
    if (!Number.isFinite(now.getTime())) throw Errors.validation({ now: "now must be a valid timestamp." });
    const validatedLeaseToken = this.validateLeaseToken(leaseToken);
    const suppliedTokenHash = sha256Hex(validatedLeaseToken);

    const outcome = await this.database.db.transaction(async (tx): Promise<{ state: "retry_wait" | "dead_letter"; nextEligibleAt?: string }> => {
      const [call] = await tx.select().from(calls).where(and(eq(calls.orgId, orgId), eq(calls.id, preliminary[0]!.callId))).limit(1).for("update");
      if (!call) throw Errors.notFound("call");
      const [job] = await tx.select().from(callDispatchJobs).where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1).for("update");
      if (!job) throw Errors.notFound("call_dispatch_job");

      const [tokenAttempt] = await tx.select().from(callDispatchAttempts)
        .where(and(eq(callDispatchAttempts.jobId, job.id), eq(callDispatchAttempts.leaseTokenHash, suppliedTokenHash)))
        .limit(1).for("update");
      if (!tokenAttempt) {
        throw new ApiError(409, "DISPATCH_LEASE_NOT_OWNED", "The supplied lease token does not own a dispatcher attempt.");
      }
      this.assertAttemptToken(tokenAttempt, validatedLeaseToken);
      const [attemptLease] = await tx.select().from(callConcurrencyLeases)
        .where(and(eq(callConcurrencyLeases.jobId, job.id), eq(callConcurrencyLeases.attemptId, tokenAttempt.id)))
        .limit(1).for("update");

      const hasCommittedWorkerReport = tokenAttempt.reportedFailureCode !== null
        || tokenAttempt.reportedFailureMessage !== null
        || tokenAttempt.reportedRetryable !== null;
      if (hasCommittedWorkerReport) {
        if (
          tokenAttempt.reportedFailureCode === null
          || tokenAttempt.reportedFailureMessage === null
          || tokenAttempt.reportedRetryable === null
          || tokenAttempt.failureCause === null
          || !tokenAttempt.completedAt
          || !attemptLease?.releasedAt
          || attemptLease.releaseReason !== `failure:${tokenAttempt.reportedFailureCode}`
        ) {
          throw new ApiError(409, "DISPATCH_STATE_CORRUPT", "The committed dispatcher failure outcome is incomplete.");
        }
        if (tokenAttempt.state === "cancelled" || tokenAttempt.state === "completed") {
          throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher failure outcome was superseded by a terminal Call outcome.");
        }
        if (tokenAttempt.state !== "retry_wait" && tokenAttempt.state !== "dead_letter") {
          throw new ApiError(409, "DISPATCH_STATE_CORRUPT", "The committed dispatcher failure state is invalid.");
        }
        if (
          tokenAttempt.reportedFailureCode !== code
          || tokenAttempt.reportedFailureMessage !== message
          || tokenAttempt.reportedRetryable !== input.retryable
        ) {
          throw Errors.conflict("DISPATCH_FAILURE_CONFLICT", "The same dispatch attempt already reported a different failure payload.");
        }
        if (tokenAttempt.state === "retry_wait") {
          if (!tokenAttempt.retryNextEligibleAt) {
            throw new ApiError(409, "DISPATCH_STATE_CORRUPT", "The committed retry outcome has no eligibility timestamp.");
          }
          return { state: "retry_wait", nextEligibleAt: tokenAttempt.retryNextEligibleAt.toISOString() };
        }
        if (tokenAttempt.retryNextEligibleAt !== null) {
          throw new ApiError(409, "DISPATCH_STATE_CORRUPT", "The committed dead-letter outcome contains retry eligibility.");
        }
        return { state: "dead_letter" };
      }

      if (tokenAttempt.state === "expired" || (attemptLease?.releasedAt && attemptLease.releaseReason === "lease_expired")) {
        throw new ApiError(409, "DISPATCH_LEASE_EXPIRED", "The dispatcher lease expired before this failure committed.");
      }
      if (tokenAttempt.id !== job.activeAttemptId) {
        throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher attempt is no longer current.");
      }
      if (job.state === "dispatched" || tokenAttempt.state === "dispatched") {
        if (job.state !== "dispatched" || tokenAttempt.state !== "dispatched") {
          throw new ApiError(409, "DISPATCH_STATE_CORRUPT", "Dispatcher acknowledgement state is inconsistent.");
        }
        throw Errors.conflict(
          "DISPATCH_ALREADY_DISPATCHED",
          "A provider-acknowledged dispatch cannot be converted into a retry or dead-letter outcome.",
        );
      }

      if (call.status === "ended" || job.state === "cancelled" || job.state === "completed") {
        throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher lease lost the terminal Call race.");
      }
      const ownership = await this.lockOwnershipTx(tx, job, validatedLeaseToken);
      const authorityNow = ownership.authorityNow;
      await this.releaseLeaseTx(tx, ownership.lease, `failure:${code}`, authorityNow);

      const delayMs = computeRetryDelayMs(ownership.attempt.sequence);
      const backoffEligibleAt = new Date(authorityNow.getTime() + delayMs);
      const nextEligibleAt = call.scheduleEarliestAt !== null && backoffEligibleAt < call.scheduleEarliestAt
        ? call.scheduleEarliestAt
        : backoffEligibleAt;
      const scheduleExpired = call.scheduleLatestAt !== null && nextEligibleAt > call.scheduleLatestAt;
      const failureCause = !input.retryable
        ? "worker_non_retryable"
        : ownership.attempt.sequence >= job.maxAttempts
          ? "max_attempts_exhausted"
          : scheduleExpired
            ? "schedule_window_expired"
            : "worker_retryable";
      const dead = failureCause !== "worker_retryable";
      const effectiveCode = failureCause === "schedule_window_expired" ? "schedule_window_expired" : code;
      const effectiveMessage = failureCause === "schedule_window_expired"
        ? "The call schedule window ended before the reported failure could be retried."
        : message;

      if (!dead) {
        await tx.update(callDispatchAttempts).set({
          state: "retry_wait", failureCode: effectiveCode, failureMessage: effectiveMessage,
          reportedFailureCode: code, reportedFailureMessage: message, reportedRetryable: input.retryable,
          failureCause,
          retryNextEligibleAt: nextEligibleAt, completedAt: authorityNow, updatedAt: authorityNow,
        }).where(eq(callDispatchAttempts.id, ownership.attempt.id));
        await tx.update(callDispatchJobs).set({
          state: "retry_wait", nextEligibleAt, lastFailureCode: effectiveCode, lastFailureMessage: effectiveMessage, updatedAt: authorityNow,
        }).where(eq(callDispatchJobs.id, job.id));
        await this.appendDispatchEventTx(tx, orgId, "call.dispatch.retry_scheduled", call.id, {
          jobId: job.id, attemptId: ownership.attempt.id, attempt: ownership.attempt.sequence,
          failureCode: effectiveCode, nextEligibleAt: nextEligibleAt.toISOString(),
        }, authorityNow);
        return { state: "retry_wait", nextEligibleAt: nextEligibleAt.toISOString() };
      }

      await tx.update(callDispatchAttempts).set({
        state: "dead_letter", failureCode: effectiveCode, failureMessage: effectiveMessage,
        reportedFailureCode: code, reportedFailureMessage: message, reportedRetryable: input.retryable,
        failureCause,
        retryNextEligibleAt: null, completedAt: authorityNow, updatedAt: authorityNow,
      }).where(eq(callDispatchAttempts.id, ownership.attempt.id));
      await tx.update(callDispatchJobs).set({
        state: "dead_letter", lastFailureCode: effectiveCode, lastFailureMessage: effectiveMessage, deadLetteredAt: authorityNow, updatedAt: authorityNow,
      }).where(eq(callDispatchJobs.id, job.id));
      await this.callService.transitionTx(tx, orgId, call.id, "ended", {
        actorType: "system",
        reason: failureCause === "schedule_window_expired" ? "dispatch.schedule_window_expired" : "dispatch.dead_letter",
        endedReason: effectiveCode,
        now: authorityNow,
      });
      await this.appendDispatchEventTx(tx, orgId, "call.dispatch.dead_lettered", call.id, {
        jobId: job.id, attemptId: ownership.attempt.id, attempt: ownership.attempt.sequence,
        failureCode: effectiveCode,
        reportedFailureCode: code,
      }, authorityNow);
      await this.appendAuditTx(tx, orgId, "call.dispatch.dead_lettered", call.id, {
        jobId: job.id,
        failureCode: effectiveCode,
        reportedFailureCode: code,
      }, authorityNow);
      return { state: "dead_letter" };
    });
    this.logDispatchEvent(outcome.state === "dead_letter" ? "attempt_dead_lettered" : "attempt_retry_scheduled");
    return outcome;
  }

  async reportCompletion(
    orgId: string,
    jobId: string,
    leaseToken: string,
    input: { endedReason?: string } = {},
    now = new Date(),
  ): Promise<{ state: "completed"; endedReason: string }> {
    const preliminary = await this.database.db.select({ callId: callDispatchJobs.callId }).from(callDispatchJobs)
      .where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1);
    if (!preliminary[0]) throw Errors.notFound("call_dispatch_job");
    const endedReason = sanitizeDispatchFailureCode(input.endedReason ?? "completed");

    return this.database.db.transaction(async (tx) => {
      // Completion, cancellation, failure and recovery all begin with the Call lock and then take
      // job -> attempt -> lease. Whichever terminal operation gets the Call lock first defines the
      // committed outcome without a lock-order cycle.
      const [call] = await tx.select().from(calls)
        .where(and(eq(calls.orgId, orgId), eq(calls.id, preliminary[0]!.callId))).limit(1).for("update");
      if (!call) throw Errors.notFound("call");
      const [job] = await tx.select().from(callDispatchJobs)
        .where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1).for("update");
      if (!job) throw Errors.notFound("call_dispatch_job");

      if (job.state === "completed") {
        if (!job.activeAttemptId || call.status !== "ended") {
          throw new ApiError(409, "DISPATCH_STATE_CORRUPT", "Completed dispatcher state is inconsistent.");
        }
        const [attempt] = await tx.select().from(callDispatchAttempts)
          .where(and(eq(callDispatchAttempts.jobId, job.id), eq(callDispatchAttempts.id, job.activeAttemptId)))
          .limit(1).for("update");
        if (!attempt || attempt.state !== "completed") {
          throw new ApiError(409, "DISPATCH_STATE_CORRUPT", "Completed dispatcher attempt is inconsistent.");
        }
        this.assertAttemptToken(attempt, leaseToken);
        if (call.endedReason !== endedReason) {
          throw Errors.conflict("DISPATCH_COMPLETION_CONFLICT", "The same dispatch attempt already completed with a different ended reason.");
        }
        return { state: "completed", endedReason };
      }

      if (call.status === "ended" || job.state === "cancelled" || job.state === "dead_letter") {
        throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher lease lost the terminal Call race.");
      }
      const ownership = await this.lockOwnershipTx(tx, job, leaseToken);
      const authorityNow = ownership.authorityNow;
      if (job.state !== "dispatched" || ownership.attempt.state !== "dispatched") {
        throw Errors.conflict("DISPATCH_NOT_ACKNOWLEDGED", "A Call cannot complete before dispatch acknowledgement commits.");
      }

      await this.callService.transitionTx(tx, orgId, call.id, "ended", {
        actorType: "worker",
        actorId: ownership.attempt.workerId,
        reason: "dispatch.completed",
        endedReason,
        now: authorityNow,
      });
      // The Call terminal trigger atomically marks the attempt/job completed and releases capacity
      // before either event can commit. Exact terminal replay returns above without duplicating it.
      await this.appendDispatchEventTx(tx, orgId, "call.dispatch.completed", call.id, {
        jobId: job.id,
        attemptId: ownership.attempt.id,
        attempt: ownership.attempt.sequence,
        endedReason,
      }, authorityNow);
      await this.appendAuditTx(tx, orgId, "call.dispatch.completed", call.id, {
        jobId: job.id,
        attemptId: ownership.attempt.id,
        endedReason,
      }, authorityNow, "worker", ownership.attempt.workerId);
      return { state: "completed", endedReason };
    });
  }

  /**
   * An outbound phone Call's dial has started and nobody has answered yet. Idempotent, and
   * never a step backwards: a Call already answered stays answered.
   */
  async reportRinging(
    orgId: string,
    jobId: string,
    leaseToken: string,
  ): Promise<{ state: "ringing" | "in-progress" }> {
    const preliminary = await this.database.db.select({ callId: callDispatchJobs.callId }).from(callDispatchJobs)
      .where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1);
    if (!preliminary[0]) throw Errors.notFound("call_dispatch_job");

    return this.database.db.transaction(async (tx) => {
      const [call] = await tx.select().from(calls).where(and(
        eq(calls.orgId, orgId), eq(calls.id, preliminary[0]!.callId),
      )).limit(1).for("update");
      if (!call) throw Errors.notFound("call");
      const [job] = await tx.select().from(callDispatchJobs).where(and(
        eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId),
      )).limit(1).for("update");
      if (!job) throw Errors.notFound("call_dispatch_job");
      const ownership = await this.lockOwnershipTx(tx, job, leaseToken);
      if (job.state !== "dispatched" || ownership.attempt.state !== "dispatched") {
        throw Errors.conflict("DISPATCH_NOT_ACKNOWLEDGED", "A Call cannot ring before dispatch acknowledgement commits.");
      }
      if (call.status === "ringing") return { state: "ringing" as const };
      if (call.status === "in-progress" || call.status === "forwarding") return { state: "in-progress" as const };
      if (call.status === "ended") throw new ApiError(409, "DISPATCH_LEASE_STALE", "The Call ended before its dial was reported.");
      if (call.status !== "queued") {
        throw Errors.conflict("CALL_RINGING_CONFLICT", "The Call is not in a state that accepts a dial report.");
      }
      await this.callService.transitionTx(tx, orgId, call.id, "ringing", {
        actorType: "worker",
        actorId: ownership.attempt.workerId,
        reason: "dispatch.outbound_dialing",
        now: ownership.authorityNow,
      });
      return { state: "ringing" as const };
    });
  }

  async reportInProgress(
    orgId: string,
    jobId: string,
    leaseToken: string,
  ): Promise<{ state: "in-progress" }> {
    const preliminary = await this.database.db.select({ callId: callDispatchJobs.callId }).from(callDispatchJobs)
      .where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1);
    if (!preliminary[0]) throw Errors.notFound("call_dispatch_job");

    return this.database.db.transaction(async (tx) => {
      const [call] = await tx.select().from(calls).where(and(
        eq(calls.orgId, orgId), eq(calls.id, preliminary[0]!.callId),
      )).limit(1).for("update");
      if (!call) throw Errors.notFound("call");
      const [job] = await tx.select().from(callDispatchJobs).where(and(
        eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId),
      )).limit(1).for("update");
      if (!job) throw Errors.notFound("call_dispatch_job");
      const ownership = await this.lockOwnershipTx(tx, job, leaseToken);
      if (job.state !== "dispatched" || ownership.attempt.state !== "dispatched") {
        throw Errors.conflict("DISPATCH_NOT_ACKNOWLEDGED", "A Call cannot start before dispatch acknowledgement commits.");
      }
      if (call.status === "in-progress" || call.status === "forwarding") return { state: "in-progress" };
      if (call.status === "ended") throw new ApiError(409, "DISPATCH_LEASE_STALE", "The Call ended before runtime start committed.");
      if (call.status !== "queued" && call.status !== "ringing") {
        throw Errors.conflict("CALL_RUNTIME_START_CONFLICT", "The Call is not in a state that accepts runtime start.");
      }
      await this.callService.transitionTx(tx, orgId, call.id, "in-progress", {
        actorType: "worker",
        actorId: ownership.attempt.workerId,
        reason: "dispatch.runtime_started",
        now: ownership.authorityNow,
      });
      return { state: "in-progress" };
    });
  }

  async recoverExpired(options: { now?: Date; limit?: number; faultAt?: ClaimFaultPoint } = {}): Promise<{ recovered: number; deadLettered: number }> {
    const requestedNow = options.now ?? new Date();
    if (!Number.isFinite(requestedNow.getTime())) throw Errors.validation({ now: "now must be a valid timestamp." });
    const limit = Math.max(1, Math.min(1000, options.limit ?? 100));
    const rows = await this.database.db.select({
      id: callConcurrencyLeases.id,
      orgId: callConcurrencyLeases.orgId,
      callId: callConcurrencyLeases.callId,
      jobId: callConcurrencyLeases.jobId,
      attemptId: callConcurrencyLeases.attemptId,
    }).from(callConcurrencyLeases)
      .innerJoin(callDispatchJobs, and(
        eq(callDispatchJobs.id, callConcurrencyLeases.jobId),
        eq(callDispatchJobs.orgId, callConcurrencyLeases.orgId),
        eq(callDispatchJobs.callId, callConcurrencyLeases.callId),
        eq(callDispatchJobs.activeAttemptId, callConcurrencyLeases.attemptId),
        eq(callDispatchJobs.state, "leased"),
      ))
      .where(and(
        isNull(callConcurrencyLeases.releasedAt),
        sql`${callConcurrencyLeases.expiresAt} <= clock_timestamp()`,
      ))
      .orderBy(asc(callConcurrencyLeases.expiresAt), asc(callConcurrencyLeases.id)).limit(limit)
      .for("update", { skipLocked: true });

    const recoveryStartedAtMs = Date.now();
    let recovered = 0;
    let deadLettered = 0;
    for (const candidate of rows) {
      const outcome = await this.database.db.transaction(async (tx) => {
        const [call] = await tx.select().from(calls).where(and(eq(calls.orgId, candidate.orgId), eq(calls.id, candidate.callId))).limit(1).for("update");
        if (!call) return "ignored" as const;
        const [job] = await tx.select().from(callDispatchJobs).where(and(eq(callDispatchJobs.orgId, candidate.orgId), eq(callDispatchJobs.id, candidate.jobId))).limit(1).for("update");
        if (!job || job.activeAttemptId !== candidate.attemptId) return "ignored" as const;
        const [attempt] = await tx.select().from(callDispatchAttempts).where(eq(callDispatchAttempts.id, candidate.attemptId)).limit(1).for("update");
        const [lease] = await tx.select().from(callConcurrencyLeases).where(eq(callConcurrencyLeases.id, candidate.id)).limit(1).for("update");
        if (!attempt || !lease || lease.releasedAt) return "ignored" as const;
        const authorityNow = await databaseAuthorityNow(tx);
        if (!attempt.leaseExpiresAt) {
          throw new ApiError(409, "DISPATCH_STATE_CORRUPT", "A leased dispatcher attempt has no ownership expiry.");
        }
        if (lease.expiresAt > authorityNow || attempt.leaseExpiresAt > authorityNow) return "ignored" as const;
        // Claim expiry reclaims only work that never crossed the dispatch acknowledgement
        // boundary. A dispatched Call owns runtime capacity until terminal Call semantics release
        // it; the expired worker token merely loses authority through lockOwnershipTx.
        if (job.state !== "leased" || attempt.state !== "leased") return "ignored" as const;

        await this.releaseLeaseTx(tx, lease, "lease_expired", authorityNow);
        this.injectClaimFault(options.faultAt, "after_capacity_release");
        const code = "worker_lease_expired";
        const message = "Worker lease expired before dispatcher ownership was cleanly released.";

        if (call.status === "ended") {
          await tx.update(callDispatchAttempts).set({ state: "completed", completedAt: authorityNow, updatedAt: authorityNow }).where(eq(callDispatchAttempts.id, attempt.id));
          await tx.update(callDispatchJobs).set({ state: "completed", completedAt: authorityNow, updatedAt: authorityNow }).where(eq(callDispatchJobs.id, job.id));
          await this.appendDispatchEventTx(tx, candidate.orgId, "call.dispatch.completed", call.id, {
            jobId: job.id, attemptId: attempt.id, attempt: attempt.sequence, reason: "call_already_ended",
          }, authorityNow);
          return "recovered" as const;
        }

        if (attempt.sequence >= job.maxAttempts) {
          await tx.update(callDispatchAttempts).set({ state: "dead_letter", failureCode: code, failureMessage: message, failureCause: "max_attempts_exhausted", retryNextEligibleAt: null, completedAt: authorityNow, updatedAt: authorityNow }).where(eq(callDispatchAttempts.id, attempt.id));
          await tx.update(callDispatchJobs).set({ state: "dead_letter", lastFailureCode: code, lastFailureMessage: message, deadLetteredAt: authorityNow, updatedAt: authorityNow }).where(eq(callDispatchJobs.id, job.id));
          await this.callService.transitionTx(tx, candidate.orgId, call.id, "ended", { actorType: "system", reason: "dispatch.lease_expired.max_attempts", endedReason: code, now: authorityNow });
          await this.appendDispatchEventTx(tx, candidate.orgId, "call.dispatch.dead_lettered", call.id, { jobId: job.id, attemptId: attempt.id, attempt: attempt.sequence, failureCode: code }, authorityNow);
          await this.appendAuditTx(tx, candidate.orgId, "call.dispatch.dead_lettered", call.id, { jobId: job.id, failureCode: code }, authorityNow);
          return "dead_letter" as const;
        }

        const nextEligibleAt = new Date(authorityNow.getTime() + computeRetryDelayMs(attempt.sequence));
        const scheduleExpired = call.scheduleLatestAt !== null && nextEligibleAt > call.scheduleLatestAt;
        if (scheduleExpired) {
          const scheduleCode = "schedule_window_expired";
          await tx.update(callDispatchAttempts).set({ state: "dead_letter", failureCode: scheduleCode, failureMessage: "The call schedule window ended before retry capacity became available.", failureCause: "schedule_window_expired", retryNextEligibleAt: null, completedAt: authorityNow, updatedAt: authorityNow }).where(eq(callDispatchAttempts.id, attempt.id));
          await tx.update(callDispatchJobs).set({ state: "dead_letter", lastFailureCode: scheduleCode, lastFailureMessage: "The call schedule window ended before retry capacity became available.", deadLetteredAt: authorityNow, updatedAt: authorityNow }).where(eq(callDispatchJobs.id, job.id));
          await this.callService.transitionTx(tx, candidate.orgId, call.id, "ended", { actorType: "system", reason: "dispatch.schedule_window_expired", endedReason: scheduleCode, now: authorityNow });
          await this.appendDispatchEventTx(tx, candidate.orgId, "call.dispatch.dead_lettered", call.id, {
            jobId: job.id, attemptId: attempt.id, attempt: attempt.sequence, failureCode: scheduleCode,
          }, authorityNow);
          await this.appendAuditTx(tx, candidate.orgId, "call.dispatch.dead_lettered", call.id, { jobId: job.id, failureCode: scheduleCode }, authorityNow);
          return "dead_letter" as const;
        }

        await tx.update(callDispatchAttempts).set({ state: "expired", failureCode: code, failureMessage: message, failureCause: "worker_lease_expired", retryNextEligibleAt: nextEligibleAt, completedAt: authorityNow, updatedAt: authorityNow }).where(eq(callDispatchAttempts.id, attempt.id));
        this.injectClaimFault(options.faultAt, "after_attempt_expiration");
        await tx.update(callDispatchJobs).set({ state: "retry_wait", nextEligibleAt, lastFailureCode: code, lastFailureMessage: message, updatedAt: authorityNow }).where(eq(callDispatchJobs.id, job.id));
        this.injectClaimFault(options.faultAt, "after_job_mutation");
        this.injectClaimFault(options.faultAt, "after_retry_calculation");
        await this.appendDispatchEventTx(tx, candidate.orgId, "call.dispatch.lease_expired", call.id, { jobId: job.id, attemptId: attempt.id, attempt: attempt.sequence, nextEligibleAt: nextEligibleAt.toISOString() }, authorityNow);
        this.injectClaimFault(options.faultAt, "before_recovery_commit");
        return "recovered" as const;
      });
      if (outcome === "recovered") recovered += 1;
      if (outcome === "dead_letter") deadLettered += 1;
    }
    this.logDispatchEvent("recovery_batch_completed", {
      scanned: rows.length,
      recovered,
      deadLettered,
      durationMs: Date.now() - recoveryStartedAtMs,
    });
    return { recovered, deadLettered };
  }

  async cancelCall(orgId: string, callId: string, context: { actorType: string; actorId?: string; reason?: string } = { actorType: "system" }, now = new Date()): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const [call] = await tx.select().from(calls).where(and(eq(calls.orgId, orgId), eq(calls.id, callId))).limit(1).for("update");
      if (!call) throw Errors.notFound("call");
      if (call.status === "ended") return;
      const [job] = await tx.select().from(callDispatchJobs).where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.callId, callId))).limit(1).for("update");
      if (!job) throw Errors.notFound("call_dispatch_job");
      if (job.state === "completed" || job.state === "dead_letter") throw Errors.conflict("CALL_DISPATCH_TERMINAL", "The Call dispatcher has already reached a terminal outcome.");

      let attempt: DispatchAttemptRow | undefined;
      let lease: ConcurrencyLeaseRow | undefined;
      if (job.activeAttemptId) {
        [attempt] = await tx.select().from(callDispatchAttempts).where(eq(callDispatchAttempts.id, job.activeAttemptId)).limit(1).for("update");
        [lease] = await tx.select().from(callConcurrencyLeases).where(and(eq(callConcurrencyLeases.jobId, job.id), isNull(callConcurrencyLeases.releasedAt))).limit(1).for("update");
      }
      if (lease) await this.releaseLeaseTx(tx, lease, "cancelled", now);
      if (attempt && (attempt.state === "leased" || attempt.state === "dispatched" || attempt.state === "retry_wait")) {
        // A retry_wait attempt already committed its failure report/outcome, including
        // completedAt -- enforce_dispatch_attempt_failure_authority makes that tuple immutable
        // once set. Only leased/dispatched attempts are reaching completedAt for the first time
        // here; a retry_wait attempt keeps its existing value so this cancellation doesn't race
        // the earlier committed failure report and get rejected as a forged rewrite.
        await tx.update(callDispatchAttempts)
          .set({ state: "cancelled", completedAt: attempt.completedAt ?? now, updatedAt: now })
          .where(eq(callDispatchAttempts.id, attempt.id));
      }
      if (job.state !== "cancelled") {
        await tx.update(callDispatchJobs).set({ state: "cancelled", cancelledAt: now, updatedAt: now }).where(eq(callDispatchJobs.id, job.id));
      }
      await this.callService.transitionTx(tx, orgId, callId, "ended", {
        actorType: context.actorType, actorId: context.actorId, reason: context.reason ?? "call.cancelled", endedReason: "cancelled", now,
      });
      await this.appendDispatchEventTx(tx, orgId, "call.dispatch.cancelled", callId, { jobId: job.id }, now);
      await this.appendAuditTx(tx, orgId, "call.dispatch.cancelled", callId, { jobId: job.id }, now, context.actorType, context.actorId);
    });
  }

  private async tryClaimOrganization(
    orgId: string,
    workerId: string,
    leaseMs: number,
    faultAt?: ClaimFaultPoint,
  ): Promise<ClaimAdmissionOutcome> {
    return this.database.db.transaction(async (tx) => {
      // Lock ownership before allocation. Terminalization also starts Call -> job, so claim and
      // cancellation cannot form an allocation<->Call lock cycle. SKIP LOCKED lets peer workers
      // make progress instead of queueing behind a Call another worker already owns.
      const lockedRows = await tx.execute(sql`
        WITH authority AS MATERIALIZED (
          SELECT clock_timestamp() AS now
        )
        SELECT c.id AS call_id, j.id AS job_id
        FROM ${callDispatchJobs} j
        JOIN ${calls} c ON c.id = j.call_id AND c.org_id = j.org_id
        CROSS JOIN authority
        WHERE j.org_id = ${orgId}
          AND j.state IN ('pending', 'retry_wait')
          AND j.attempt_count < j.max_attempts
          AND c.status IN ('scheduled', 'queued')
          AND c.type <> 'inboundPhoneCall'
          AND (c.schedule_earliest_at IS NULL OR c.schedule_earliest_at <= authority.now)
          AND (
            j.next_eligible_at <= authority.now
            OR (c.schedule_latest_at IS NOT NULL AND c.schedule_latest_at < authority.now)
          )
        ORDER BY
          GREATEST(j.next_eligible_at, COALESCE(c.schedule_earliest_at, j.next_eligible_at)) ASC,
          j.created_at ASC,
          j.id ASC
        FOR UPDATE OF c, j SKIP LOCKED
        LIMIT 1
      `);
      const locked = lockedRows[0] as { call_id?: string; job_id?: string } | undefined;
      if (!locked?.call_id || !locked.job_id) {
        await this.advanceFairnessTx(tx, orgId, await databaseAuthorityNow(tx));
        return { kind: "fairness_candidate_skipped" };
      }

      const [call] = await tx.select().from(calls).where(and(eq(calls.orgId, orgId), eq(calls.id, locked.call_id))).limit(1);
      const [job] = await tx.select().from(callDispatchJobs).where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, locked.job_id))).limit(1);
      if (!call || !job) {
        await this.advanceFairnessTx(tx, orgId, await databaseAuthorityNow(tx));
        return { kind: "fairness_candidate_skipped" };
      }

      // Candidate discovery is only an optimization. Admission is re-decided from PostgreSQL
      // time after the exact Call/job rows are locked, so a caller clock cannot make work early,
      // stale, or expired while this transaction waits on authoritative state.
      const admissionAuthorityNow = await databaseAuthorityNow(tx);

      // Re-check every mutable/authoritative eligibility fact while the exact Call/job rows are
      // locked. Candidate discovery is an optimization, never the admission authority.
      const terminalOrInvalid = call.status === "ended"
        || call.type === "inboundPhoneCall"
        || !(["scheduled", "queued"] as const).includes(call.status as "scheduled" | "queued")
        || !(["pending", "retry_wait"] as const).includes(job.state as "pending" | "retry_wait")
        || job.attemptCount >= job.maxAttempts;
      const beforeEarliest = call.scheduleEarliestAt !== null && admissionAuthorityNow < call.scheduleEarliestAt;
      const beforeJobEligibility = admissionAuthorityNow < job.nextEligibleAt;

      if (terminalOrInvalid || beforeEarliest || (beforeJobEligibility && !(call.scheduleLatestAt && admissionAuthorityNow > call.scheduleLatestAt))) {
        await this.advanceFairnessTx(tx, orgId, admissionAuthorityNow);
        return { kind: "fairness_candidate_skipped" };
      }

      if (call.scheduleLatestAt !== null && admissionAuthorityNow > call.scheduleLatestAt) {
        await this.deadLetterBeforeLeaseTx(
          tx, call, job, workerId, "schedule_window_expired",
          "The Call schedule window expired before dispatcher admission.", admissionAuthorityNow,
        );
        await this.advanceFairnessTx(tx, orgId, admissionAuthorityNow);
        return { kind: "schedule_expired_before_admission" };
      }

      const allocation = await this.advanceFairnessTx(tx, orgId, admissionAuthorityNow);
      if (!allocation || allocation.activeLeaseCount >= allocation.concurrencyLimit) {
        return { kind: "organization_saturated" };
      }

      let [resolution] = await tx.select().from(callRuntimeResolutions).where(and(
        eq(callRuntimeResolutions.orgId, orgId),
        eq(callRuntimeResolutions.callId, call.id),
      )).limit(1);

      if (call.status === "scheduled") {
        if (resolution) {
          await this.deadLetterBeforeLeaseTx(
            tx, call, job, workerId, "runtime_resolution_premature",
            "Scheduled Call already had a durable runtime resolution before admission.", admissionAuthorityNow,
          );
          return { kind: "runtime_resolution_failure_before_admission" };
        }
        try {
          const runtime = await this.assistantRuntime.resolveTx(tx, orgId, call.assistantId, {
            source: "outbound",
            ...(call.assistantVersionRequested ? { assistantVersion: call.assistantVersionRequested as `v${number}` } : {}),
          });
          const squadGraph = call.squadId
            ? await this.callService.resolveSquadGraphTx(tx, orgId, call.squadId, "outbound", call.assistantId)
            : null;
          if (!call.phoneNumberId) {
            throw new Error("A scheduled outbound Call has no phone number to freeze.");
          }
          // The carrier credential generation is selected NOW, not when the Call was scheduled.
          // A rotation while it waited must make the new generation authoritative; naming the
          // old generation would leave a durable Call that cannot actually be dialled.
          const telephonySnapshot = await this.callService.assertPhoneNumberTx(
            tx, orgId, call.phoneNumberId,
          );
          // Decided here, inside the admission transaction, so the account a Call bills is
          // fixed at the same instant as the Assistant version and the Squad topology. A
          // failure to resolve one throws into the existing catch below and dead-letters
          // before the lease -- a Call is never admitted with an account it cannot use.
          const providerAccounts = await this.callService.resolveProviderAccountsTx(tx, orgId, runtime, call.assistantOverrides);
          // Tool call routing is frozen at the same instant, from the number this Call dials through.
          const toolRoutes = await this.callService.toolCallRoutesTx(tx, orgId, runtime, call.phoneNumberId ?? null);
          [resolution] = await tx.insert(callRuntimeResolutions)
            .values(this.callService.runtimeResolutionValues(
              call.id, runtime, admissionAuthorityNow, squadGraph, providerAccounts, toolRoutes,
            ))
            .returning();
          // The structured-output revisions this Call runs, pinned in the SAME transaction that
          // freezes its Assistant version and Squad topology. A deferred (scheduled) Call
          // resolves its version here rather than at creation, so this is where its pins belong.
          await this.structuredOutputScheduling.pinRevisionsForCallTx(
            tx, orgId, [call.id],
            [runtime.assistantVersionId, ...(squadGraph?.members ?? []).map((member) => member.assistantVersionId)],
          );
          // Round C.4: the whole reachable Squad universe, frozen atomically with the resolution.
          if (squadGraph) {
            await this.squadUniverse.freezeTx(tx, {
              orgId, callId: call.id, admittedSquadId: squadGraph.squadId,
              loadSquad: (squadId) => this.callService.resolveSquadGraphTx(tx, orgId, squadId, "outbound"),
              resolveTransient: (definition) => normalizeTransientSquadForAdmission(
                definition,
                (assistantId) => this.assistantRuntime.resolve(orgId, assistantId, { source: "outbound" }),
              ),
            });
          }
          this.injectClaimFault(faultAt, "after_runtime_resolution");

          await this.callService.transitionTx(tx, orgId, call.id, "queued", {
            actorType: "system",
            reason: "dispatch.execution_eligible",
            resolvedAssistantVersionId: runtime.assistantVersionId,
            resolvedAssistantVersionLabel: runtime.assistantVersion,
            telephonySnapshot,
            now: admissionAuthorityNow,
          });
          this.injectClaimFault(faultAt, "after_call_transition");
        } catch (error) {
          if (error instanceof DispatchClaimFaultInjectedError) throw error;
          const code = error instanceof ApiError ? sanitizeDispatchFailureCode(error.code) : "runtime_resolution_failed";
          const message = sanitizeDispatchFailureMessage(error);
          await this.deadLetterBeforeLeaseTx(tx, call, job, workerId, code, message, admissionAuthorityNow);
          return { kind: "runtime_resolution_failure_before_admission" };
        }
      } else if (!resolution) {
        // One-time upgrade recovery for Calls created before durable runtime snapshots.
        //
        // Gated on the Call's own DURABLE PROVENANCE, never on the absence of a resolution row.
        // Absence is also what a bug looks like: keying the compatibility path on it would let a
        // modern Call whose resolution went missing be silently re-resolved against today's
        // Latest, after it had already been admitted against something else. A Call stamped with
        // the snapshot contract is structurally excluded here and is refused instead.
        //
        // `runtimeRehydratedAt` is the one-way latch. If recovery already ran for this Call, it
        // does not run again -- a second pass would be a second re-resolution, not a recovery.
        if (
          !call.legacyRehydrationEligible
          || call.runtimeRehydratedAt !== null
          || !call.resolvedAssistantVersionLabel
          || !call.resolvedAssistantVersionId
        ) {
          await this.deadLetterBeforeLeaseTx(
            tx, call, job, workerId, "runtime_resolution_missing",
            "Queued Call has no durable exact runtime resolution.", admissionAuthorityNow,
          );
          return { kind: "runtime_resolution_failure_before_admission" };
        }
        try {
          const runtime = await this.assistantRuntime.resolveTx(tx, orgId, call.assistantId, {
            source: "outbound",
            assistantVersion: call.resolvedAssistantVersionLabel as `v${number}`,
          });
          const squadGraph = call.squadId
            ? await this.callService.resolveSquadGraphTx(tx, orgId, call.squadId, "outbound", call.assistantId)
            : null;
          const providerAccounts = await this.callService.resolveProviderAccountsTx(tx, orgId, runtime, call.assistantOverrides);
          const toolRoutes = await this.callService.toolCallRoutesTx(tx, orgId, runtime, call.phoneNumberId ?? null);
          const values = this.callService.runtimeResolutionValues(
            call.id, runtime, admissionAuthorityNow, squadGraph, providerAccounts, toolRoutes,
          );
          values.warnings = [
            ...values.warnings,
            {
              code: "LEGACY_CALL_RUNTIME_REHYDRATED" as const,
              message: "This queued Call predates durable Call runtime snapshots; its exact Assistant version was preserved and Tool versions were re-resolved during dispatcher migration recovery.",
            },
          ];
          // Recorded on the Call BEFORE the resolution that claims it: the database refuses a
          // resolution carrying the rehydration warning unless the Call already shows the
          // provenance, so the warning cannot be forged onto a modern Call. Committing in the
          // same transaction makes the latch and the recovery atomic -- there is no state where
          // one exists without the other.
          const latched = await tx.update(calls).set({
            runtimeRehydratedAt: admissionAuthorityNow,
            updatedAt: admissionAuthorityNow,
          }).where(and(
            eq(calls.id, call.id),
            eq(calls.orgId, orgId),
            eq(calls.legacyRehydrationEligible, true),
            isNull(calls.runtimeRehydratedAt),
          )).returning({ id: calls.id });
          if (latched.length !== 1) {
            // Another admission attempt latched it first. Refuse rather than race into a second
            // re-resolution.
            throw new ApiError(409, "runtime_resolution_rehydration_conflict", "Legacy runtime rehydration already ran for this Call.");
          }

          [resolution] = await tx.insert(callRuntimeResolutions).values(values).returning();
          // A legacy Call being rehydrated freezes its pins now, for the same reason: this is
          // the transaction in which it acquires an executable configuration at all.
          await this.structuredOutputScheduling.pinRevisionsForCallTx(
            tx, orgId, [call.id],
            [values.assistantVersionId, ...(squadGraph?.members ?? []).map((member: { assistantVersionId: string | null }) => member.assistantVersionId)],
          );
          if (squadGraph) {
            await this.squadUniverse.freezeTx(tx, {
              orgId, callId: call.id, admittedSquadId: squadGraph.squadId,
              loadSquad: (squadId) => this.callService.resolveSquadGraphTx(tx, orgId, squadId, "outbound"),
              resolveTransient: (definition) => normalizeTransientSquadForAdmission(
                definition,
                (assistantId) => this.assistantRuntime.resolve(orgId, assistantId, { source: "outbound" }),
              ),
            });
          }
          this.injectClaimFault(faultAt, "after_runtime_resolution");
        } catch (error) {
          if (error instanceof DispatchClaimFaultInjectedError) throw error;
          const code = error instanceof ApiError ? sanitizeDispatchFailureCode(error.code) : "runtime_resolution_rehydration_failed";
          const message = sanitizeDispatchFailureMessage(error);
          await this.deadLetterBeforeLeaseTx(tx, call, job, workerId, code, message, admissionAuthorityNow);
          return { kind: "runtime_resolution_failure_before_admission" };
        }
      } else {
        this.injectClaimFault(faultAt, "after_runtime_resolution");
      }
      if (!resolution) throw new Error("Runtime resolution insert did not return a row.");

      // Re-read PostgreSQL time immediately before minting ownership. Runtime resolution can take
      // long enough to cross a schedule boundary, and ownership duration must start at the real
      // acquisition point rather than the earlier admission check.
      const leaseAuthorityNow = await databaseAuthorityNow(tx);
      if (call.scheduleEarliestAt !== null && leaseAuthorityNow < call.scheduleEarliestAt) {
        // Runtime resolution was created in this transaction. Abort rather than committing a
        // snapshot for work that no longer reaches ownership acquisition.
        throw new Error("Dispatcher ownership window moved before lease acquisition.");
      }
      if (call.scheduleLatestAt !== null && leaseAuthorityNow > call.scheduleLatestAt) {
        await this.deadLetterBeforeLeaseTx(
          tx, call, job, workerId, "schedule_window_expired",
          "The Call schedule window expired before dispatcher ownership was acquired.", leaseAuthorityNow,
        );
        return { kind: "schedule_expired_before_admission" };
      }
      const leaseToken = randomToken(32);
      const leaseTokenHash = sha256Hex(leaseToken);
      const leaseExpiresAt = new Date(leaseAuthorityNow.getTime() + leaseMs);
      const sequence = job.attemptCount + 1;
      const attemptId = newId("callDispatchAttempt");
      const leaseId = newId("callConcurrencyLease");

      await tx.insert(callDispatchAttempts).values({
        id: attemptId, orgId, jobId: job.id, callId: call.id, sequence,
        state: "leased", workerId, leaseTokenHash, leaseStartedAt: leaseAuthorityNow, leaseExpiresAt,
        createdAt: leaseAuthorityNow, updatedAt: leaseAuthorityNow,
      });
      this.injectClaimFault(faultAt, "after_attempt_insert");

      await tx.update(callDispatchJobs).set({
        state: "leased", attemptCount: sequence, activeAttemptId: attemptId, leasedAt: leaseAuthorityNow,
        lastFailureCode: null, lastFailureMessage: null, updatedAt: leaseAuthorityNow,
      }).where(eq(callDispatchJobs.id, job.id));
      this.injectClaimFault(faultAt, "after_job_lease_update");
      this.injectClaimFault(faultAt, "before_capacity_lease_insert");

      await tx.insert(callConcurrencyLeases).values({
        id: leaseId, orgId, jobId: job.id, attemptId, callId: call.id, workerId, leaseTokenHash,
        acquiredAt: leaseAuthorityNow, expiresAt: leaseExpiresAt, lastHeartbeatAt: leaseAuthorityNow,
        createdAt: leaseAuthorityNow, updatedAt: leaseAuthorityNow,
      });
      this.injectClaimFault(faultAt, "after_capacity_lease_insert");

      await this.appendDispatchEventTx(tx, orgId, "call.dispatch.leased", call.id, {
        jobId: job.id, attemptId, attempt: sequence, leaseExpiresAt: leaseExpiresAt.toISOString(),
      }, leaseAuthorityNow);
      this.logDispatchEvent("capacity_reservation_active", {
        activeLeaseCount: allocation.activeLeaseCount + 1,
        concurrencyLimit: allocation.concurrencyLimit,
      });

      return {
        kind: "claimed",
        claim: {
          orgId,
          callId: call.id,
          jobId: job.id,
          attemptId,
          attempt: sequence,
          leaseToken,
          leaseExpiresAt: leaseExpiresAt.toISOString(),
          providerIdempotencyKey: job.providerIdempotencyKey,
          runtime: {
            assistantVersionId: resolution.assistantVersionId,
            assistantVersion: resolution.assistantVersionLabel,
            toolVersions: resolution.toolVersions,
          },
        },
      };
    });
  }

  private async advanceFairnessTx(tx: any, orgId: string, now: Date) {
    const rows = await tx.execute(sql`
      UPDATE ${organizationConcurrencyLimits}
      -- The trigger replaces this requested change with the next database-owned sequence value.
      -- Supplying no authority value here keeps caller-controlled SQL from poisoning global order.
      SET last_dispatch_turn = last_dispatch_turn + 1,
          last_dispatch_turn_at = ${now.toISOString()},
          updated_at = ${now.toISOString()}
      WHERE org_id = ${orgId}
      RETURNING org_id, concurrency_limit, active_lease_count, last_dispatch_turn
    `);
    const row = (rows.rows?.[0] ?? rows[0]) as {
      org_id?: string;
      concurrency_limit?: number;
      active_lease_count?: number;
      last_dispatch_turn?: number | string;
    } | undefined;
    if (!row?.org_id) return null;
    return {
      concurrencyLimit: Number(row.concurrency_limit),
      activeLeaseCount: Number(row.active_lease_count),
      lastDispatchTurn: Number(row.last_dispatch_turn),
    };
  }

  private injectClaimFault(configured: ClaimFaultPoint | undefined, point: ClaimFaultPoint): void {
    if (configured === point) throw new DispatchClaimFaultInjectedError(point);
  }

  private logAdmissionOutcome(
    event:
      | "claim_success"
      | "no_eligible_work"
      | "organization_saturated"
      | "fairness_candidate_skipped"
      | "schedule_expired_before_admission"
      | "runtime_resolution_failure_before_admission"
      | "claim_transaction_rollback",
    candidateWindow: number,
  ): void {
    // Keep operational dimensions bounded and low-cardinality. IDs, PII, tokens, hashes,
    // credentials and provider configuration belong in neither metric labels nor this log payload.
    this.logger.log({ event, component: "call_dispatch_admission", candidateWindow });
  }

  // Shared operational-log sink for heartbeat/retry/recovery outcomes. Every payload here is a
  // bounded, low-cardinality count, duration, or state label: never a job/attempt/call id, worker
  // id, lease token, lease-token hash, or failure message. Those never belong in logs/traces.
  private logDispatchEvent(event: string, fields: Record<string, number | string | boolean> = {}): void {
    this.logger.log({ event, component: "call_dispatch_lifecycle", ...fields });
  }

  private async deadLetterBeforeLeaseTx(tx: any, call: CallRow, job: DispatchJobRow, workerId: string, rawCode: string, rawMessage: string, now: Date): Promise<void> {
    const code = sanitizeDispatchFailureCode(rawCode);
    const message = sanitizeDispatchFailureMessage(rawMessage);
    const sequence = job.attemptCount + 1;
    const attemptId = newId("callDispatchAttempt");
    await tx.insert(callDispatchAttempts).values({
      id: attemptId, orgId: call.orgId, jobId: job.id, callId: call.id, sequence,
      state: "dead_letter", workerId, failureCode: code, failureMessage: message,
      failureCause: "runtime_resolution_failure", retryNextEligibleAt: null, completedAt: now,
      createdAt: now, updatedAt: now,
    });
    await tx.update(callDispatchJobs).set({
      state: "dead_letter", attemptCount: sequence, activeAttemptId: attemptId,
      lastFailureCode: code, lastFailureMessage: message, deadLetteredAt: now, updatedAt: now,
    }).where(eq(callDispatchJobs.id, job.id));
    if (call.status !== "ended") {
      await this.callService.transitionTx(tx, call.orgId, call.id, "ended", {
        actorType: "system", reason: "dispatch.eligibility_failed", endedReason: code, now,
      });
    }
    await this.appendDispatchEventTx(tx, call.orgId, "call.dispatch.dead_lettered", call.id, {
      jobId: job.id, attemptId, attempt: sequence, failureCode: code,
    }, now);
    await this.appendAuditTx(tx, call.orgId, "call.dispatch.dead_lettered", call.id, { jobId: job.id, failureCode: code }, now);
  }

  private async lockOwnershipTx(tx: any, job: DispatchJobRow, leaseTokenRaw: string): Promise<{ attempt: DispatchAttemptRow; lease: ConcurrencyLeaseRow; authorityNow: Date }> {
    const leaseToken = this.validateLeaseToken(leaseTokenRaw);
    if (!job.activeAttemptId || !(["leased", "dispatched"] as const).includes(job.state as "leased" | "dispatched")) {
      throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher lease is no longer current.");
    }
    const [attempt] = await tx.select().from(callDispatchAttempts).where(and(eq(callDispatchAttempts.jobId, job.id), eq(callDispatchAttempts.id, job.activeAttemptId))).limit(1).for("update");
    if (!attempt) throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher attempt is no longer current.");
    const [lease] = await tx.select().from(callConcurrencyLeases).where(and(eq(callConcurrencyLeases.jobId, job.id), eq(callConcurrencyLeases.attemptId, attempt.id))).limit(1).for("update");
    if (!lease || lease.releasedAt) throw new ApiError(409, "DISPATCH_LEASE_EXPIRED", "The dispatcher lease has expired or been released.");
    if (
      !attempt.leaseExpiresAt
      || attempt.workerId !== lease.workerId
      || attempt.leaseTokenHash !== lease.leaseTokenHash
      || attempt.leaseExpiresAt.getTime() !== lease.expiresAt.getTime()
    ) {
      throw new ApiError(409, "DISPATCH_STATE_CORRUPT", "Dispatcher attempt and capacity lease ownership disagree.");
    }
    // Read the authoritative clock only after every ownership row is locked. A request that began
    // before expiry but waited behind another transaction must not retain stale worker authority.
    const authorityNow = await databaseAuthorityNow(tx);
    if (lease.expiresAt <= authorityNow || attempt.leaseExpiresAt <= authorityNow) {
      throw new ApiError(409, "DISPATCH_LEASE_EXPIRED", "The dispatcher lease has expired or been released.");
    }
    const suppliedHash = sha256Hex(leaseToken);
    if (!constantTimeEqual(lease.leaseTokenHash, suppliedHash) || !constantTimeEqual(attempt.leaseTokenHash ?? "", suppliedHash)) {
      throw new ApiError(409, "DISPATCH_LEASE_NOT_OWNED", "The supplied lease token does not own this dispatcher attempt.");
    }
    return { attempt, lease, authorityNow };
  }

  private assertAttemptToken(attempt: DispatchAttemptRow, leaseTokenRaw: string): void {
    const leaseToken = this.validateLeaseToken(leaseTokenRaw);
    const suppliedHash = sha256Hex(leaseToken);
    if (!attempt.leaseTokenHash || !constantTimeEqual(attempt.leaseTokenHash, suppliedHash)) {
      throw new ApiError(409, "DISPATCH_LEASE_NOT_OWNED", "The supplied lease token does not own this dispatcher attempt.");
    }
  }

  private async releaseLeaseTx(tx: any, lease: ConcurrencyLeaseRow, reason: string, now: Date): Promise<void> {
    if (lease.releasedAt) return;
    await tx.update(callConcurrencyLeases).set({ releasedAt: now, releaseReason: reason.slice(0, 256), updatedAt: now })
      .where(and(eq(callConcurrencyLeases.id, lease.id), isNull(callConcurrencyLeases.releasedAt)));
  }

  private async appendDispatchEventTx(tx: any, orgId: string, eventType: OrganizationScopedEventType, callId: string, payload: Record<string, unknown>, now: Date): Promise<void> {
    // Deliberately only identifiers/numbers/safe failure codes. Lease tokens and failure messages
    // are never copied into the outbox.
    await emitPlatformEvent(tx, { orgId, type: eventType, aggregateId: callId, payload: { callId, ...payload }, createdAt: now });
  }

  private async appendAuditTx(tx: any, orgId: string, action: string, callId: string, metadata: Record<string, unknown>, now: Date, actorType = "system", actorId?: string): Promise<void> {
    await tx.insert(auditEvents).values({
      id: newId("audit"), orgId, actorType, actorId: actorId ?? null,
      action, resourceType: "call", resourceId: callId, metadata, createdAt: now,
    });
  }

  private validateWorkerId(value: string): string {
    const workerId = typeof value === "string" ? value.trim() : "";
    if (!WORKER_ID_PATTERN.test(workerId)) {
      throw Errors.validation({
        workerId: "workerId must be 1-128 safe ASCII characters and may contain letters, digits, '.', '_', ':', '@', '/', or '-'.",
      });
    }
    return workerId;
  }

  private validateLeaseToken(value: string): string {
    if (!LEASE_TOKEN_PATTERN.test(value)) {
      throw new ApiError(409, "DISPATCH_LEASE_NOT_OWNED", "The supplied lease token does not own this dispatcher attempt.");
    }
    return value;
  }

  private validateCandidateOrganizations(value: number): number {
    if (!Number.isInteger(value) || value < 1 || value > 256) {
      throw Errors.validation({ candidateOrganizations: "candidateOrganizations must be an integer between 1 and 256." });
    }
    return value;
  }

  private validateLeaseMs(value: number): number {
    if (!Number.isInteger(value) || value < 1_000 || value > MAX_LEASE_EXTENSION_MS) throw Errors.validation({ leaseMs: `lease duration must be an integer between 1000 and ${MAX_LEASE_EXTENSION_MS} milliseconds.` });
    return value;
  }
}
