import { Injectable } from "@nestjs/common";
import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import {
  auditEvents,
  callConcurrencyLeases,
  callDispatchAttempts,
  callDispatchJobs,
  callRuntimeResolutions,
  calls,
  organizationConcurrencyLimits,
  outboxEvents,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { constantTimeEqual, randomToken, sha256Hex } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { AssistantRuntimeResolver } from "../assistants/assistant-runtime-resolver.service.js";
import { CallService } from "./call.service.js";

const DEFAULT_LEASE_MS = 30_000;
const MAX_LEASE_EXTENSION_MS = 5 * 60_000;
const DEFAULT_CANDIDATE_ORGS = 32;
const FAILURE_MESSAGE_LIMIT = 1000;

type DispatchJobRow = typeof callDispatchJobs.$inferSelect;
type DispatchAttemptRow = typeof callDispatchAttempts.$inferSelect;
type ConcurrencyLeaseRow = typeof callConcurrencyLeases.$inferSelect;
type CallRow = typeof calls.$inferSelect;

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
    toolVersions: Array<{ toolId: string; toolVersionId: string; toolVersion: string }>;
  };
};

export function sanitizeDispatchFailureMessage(input: unknown): string {
  const raw = input instanceof Error ? input.message : String(input ?? "dispatch failed");
  return raw
    .replace(/[\r\n\0]+/g, " ")
    .replace(/\bBearer\s+[A-Za-z0-9._~+\-/=]+/gi, "Bearer [REDACTED]")
    .replace(/\b(authorization|proxy-authorization|x-api-key|api-key|token|secret|password|credential)\s*[:=]\s*([^\s,;]+)/gi, "$1=[REDACTED]")
    .replace(/:\/\/([^/@\s:]+):([^/@\s]+)@/g, "://[REDACTED]@")
    .replace(/([?&](?:access_token|api_key|apikey|token|secret|password|credential|key)=)[^&#\s]+/gi, "$1[REDACTED]")
    .slice(0, FAILURE_MESSAGE_LIMIT);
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
  return Math.max(0, Math.round(bounded + jitter));
}

@Injectable()
export class CallDispatcherService {
  constructor(
    private readonly database: Database,
    private readonly assistantRuntime: AssistantRuntimeResolver,
    private readonly callService: CallService,
  ) {}

  async claimNext(workerIdRaw: string, options: { now?: Date; leaseMs?: number; candidateOrganizations?: number } = {}): Promise<DispatchClaim | null> {
    const workerId = this.validateWorkerId(workerIdRaw);
    const now = options.now ?? new Date();
    const leaseMs = this.validateLeaseMs(options.leaseMs ?? DEFAULT_LEASE_MS);
    const candidateLimit = Math.max(1, Math.min(256, options.candidateOrganizations ?? DEFAULT_CANDIDATE_ORGS));

    const candidates = await this.database.client`
      SELECT j.org_id
      FROM call_dispatch_jobs j
      JOIN calls c ON c.id = j.call_id AND c.org_id = j.org_id
      JOIN organization_concurrency_limits l ON l.org_id = j.org_id
      WHERE j.state IN ('pending', 'retry_wait')
        AND j.next_eligible_at <= ${now.toISOString()}
        AND j.attempt_count < j.max_attempts
        AND c.status IN ('scheduled', 'queued')
        AND c.type <> 'inboundPhoneCall'
      GROUP BY j.org_id, l.last_dispatch_turn_at
      ORDER BY l.last_dispatch_turn_at ASC NULLS FIRST, min(j.next_eligible_at) ASC, j.org_id ASC
      LIMIT ${candidateLimit}
    ` as unknown as Array<{ org_id: string }>;

    for (const candidate of candidates) {
      const claim = await this.tryClaimOrganization(candidate.org_id, workerId, now, leaseMs);
      if (claim) return claim;
    }
    return null;
  }

  async heartbeat(orgId: string, jobId: string, leaseToken: string, extensionMs = DEFAULT_LEASE_MS, now = new Date()): Promise<{ leaseExpiresAt: string }> {
    const extension = this.validateLeaseMs(extensionMs);
    return this.database.db.transaction(async (tx) => {
      const [job] = await tx.select().from(callDispatchJobs).where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1).for("update");
      if (!job) throw Errors.notFound("call_dispatch_job");
      const ownership = await this.lockOwnershipTx(tx, job, leaseToken, now);
      const requested = new Date(now.getTime() + extension);
      const nextExpiry = requested > ownership.lease.expiresAt ? requested : ownership.lease.expiresAt;
      const [lease] = await tx.update(callConcurrencyLeases).set({
        expiresAt: nextExpiry,
        lastHeartbeatAt: now,
        updatedAt: now,
      }).where(eq(callConcurrencyLeases.id, ownership.lease.id)).returning();
      if (!lease) throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher lease is no longer current.");
      await tx.update(callDispatchAttempts).set({
        leaseExpiresAt: nextExpiry,
        updatedAt: now,
      }).where(eq(callDispatchAttempts.id, ownership.attempt.id));
      return { leaseExpiresAt: lease.expiresAt.toISOString() };
    });
  }

  async acknowledgeDispatched(orgId: string, jobId: string, leaseToken: string, providerDispatchId?: string, now = new Date()): Promise<{ state: "dispatched"; providerDispatchId: string | null }> {
    if (providerDispatchId && (providerDispatchId.length > 512 || /[\r\n\0]/.test(providerDispatchId))) {
      throw Errors.validation({ providerDispatchId: "providerDispatchId is invalid." });
    }
    return this.database.db.transaction(async (tx) => {
      const [job] = await tx.select().from(callDispatchJobs).where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1).for("update");
      if (!job) throw Errors.notFound("call_dispatch_job");
      const ownership = await this.lockOwnershipTx(tx, job, leaseToken, now);

      if (job.state === "dispatched") {
        if (ownership.attempt.state !== "dispatched") throw new ApiError(409, "DISPATCH_STATE_CORRUPT", "Dispatch job and attempt state disagree.");
        if (providerDispatchId && ownership.attempt.providerDispatchId && providerDispatchId !== ownership.attempt.providerDispatchId) {
          throw Errors.conflict("DISPATCH_ACK_CONFLICT", "The same lease already acknowledged a different provider dispatch id.");
        }
        return { state: "dispatched", providerDispatchId: ownership.attempt.providerDispatchId };
      }
      if (job.state !== "leased" || ownership.attempt.state !== "leased") {
        throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher lease is no longer claimable.");
      }

      await tx.update(callDispatchAttempts).set({
        state: "dispatched",
        providerDispatchId: providerDispatchId ?? null,
        dispatchedAt: now,
        updatedAt: now,
      }).where(eq(callDispatchAttempts.id, ownership.attempt.id));
      await tx.update(callDispatchJobs).set({ state: "dispatched", dispatchedAt: now, updatedAt: now }).where(eq(callDispatchJobs.id, job.id));
      await this.appendDispatchEventTx(tx, orgId, "call.dispatch.acknowledged", job.callId, {
        jobId: job.id,
        attemptId: ownership.attempt.id,
        attempt: ownership.attempt.sequence,
      }, now);
      return { state: "dispatched", providerDispatchId: providerDispatchId ?? null };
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

    return this.database.db.transaction(async (tx) => {
      const [call] = await tx.select().from(calls).where(and(eq(calls.orgId, orgId), eq(calls.id, preliminary[0]!.callId))).limit(1).for("update");
      if (!call) throw Errors.notFound("call");
      const [job] = await tx.select().from(callDispatchJobs).where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, jobId))).limit(1).for("update");
      if (!job) throw Errors.notFound("call_dispatch_job");
      const ownership = await this.lockOwnershipTx(tx, job, leaseToken, now);
      await this.releaseLeaseTx(tx, ownership.lease, `failure:${code}`, now);

      const delayMs = computeRetryDelayMs(ownership.attempt.sequence);
      const nextEligibleAt = new Date(now.getTime() + delayMs);
      const scheduleExpired = call.scheduleLatestAt !== null && nextEligibleAt > call.scheduleLatestAt;
      const dead = !input.retryable || ownership.attempt.sequence >= job.maxAttempts || scheduleExpired;

      if (!dead) {
        await tx.update(callDispatchAttempts).set({
          state: "retry_wait", failureCode: code, failureMessage: message, completedAt: now, updatedAt: now,
        }).where(eq(callDispatchAttempts.id, ownership.attempt.id));
        await tx.update(callDispatchJobs).set({
          state: "retry_wait", nextEligibleAt, lastFailureCode: code, lastFailureMessage: message, updatedAt: now,
        }).where(eq(callDispatchJobs.id, job.id));
        await this.appendDispatchEventTx(tx, orgId, "call.dispatch.retry_scheduled", call.id, {
          jobId: job.id, attemptId: ownership.attempt.id, attempt: ownership.attempt.sequence,
          failureCode: code, nextEligibleAt: nextEligibleAt.toISOString(),
        }, now);
        return { state: "retry_wait", nextEligibleAt: nextEligibleAt.toISOString() };
      }

      await tx.update(callDispatchAttempts).set({
        state: "dead_letter", failureCode: code, failureMessage: message, completedAt: now, updatedAt: now,
      }).where(eq(callDispatchAttempts.id, ownership.attempt.id));
      await tx.update(callDispatchJobs).set({
        state: "dead_letter", lastFailureCode: code, lastFailureMessage: message, deadLetteredAt: now, updatedAt: now,
      }).where(eq(callDispatchJobs.id, job.id));
      if (call.status !== "ended") {
        await this.callService.transitionTx(tx, orgId, call.id, "ended", {
          actorType: "system", reason: "dispatch.dead_letter", endedReason: code, now,
        });
      }
      await this.appendDispatchEventTx(tx, orgId, "call.dispatch.dead_lettered", call.id, {
        jobId: job.id, attemptId: ownership.attempt.id, attempt: ownership.attempt.sequence, failureCode: code,
      }, now);
      await this.appendAuditTx(tx, orgId, "call.dispatch.dead_lettered", call.id, { jobId: job.id, failureCode: code }, now);
      return { state: "dead_letter" };
    });
  }

  async recoverExpired(options: { now?: Date; limit?: number } = {}): Promise<{ recovered: number; deadLettered: number }> {
    const now = options.now ?? new Date();
    const limit = Math.max(1, Math.min(1000, options.limit ?? 100));
    const rows = await this.database.db.select({
      id: callConcurrencyLeases.id,
      orgId: callConcurrencyLeases.orgId,
      callId: callConcurrencyLeases.callId,
      jobId: callConcurrencyLeases.jobId,
      attemptId: callConcurrencyLeases.attemptId,
    }).from(callConcurrencyLeases).where(and(isNull(callConcurrencyLeases.releasedAt), lte(callConcurrencyLeases.expiresAt, now)))
      .orderBy(asc(callConcurrencyLeases.expiresAt), asc(callConcurrencyLeases.id)).limit(limit);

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
        if (!attempt || !lease || lease.releasedAt || lease.expiresAt > now) return "ignored" as const;
        if (!(["leased", "dispatched"] as const).includes(job.state as "leased" | "dispatched") || !(["leased", "dispatched"] as const).includes(attempt.state as "leased" | "dispatched")) return "ignored" as const;

        await this.releaseLeaseTx(tx, lease, "lease_expired", now);
        const code = "worker_lease_expired";
        const message = "Worker lease expired before dispatcher ownership was cleanly released.";

        if (call.status === "ended") {
          await tx.update(callDispatchAttempts).set({ state: "completed", completedAt: now, updatedAt: now }).where(eq(callDispatchAttempts.id, attempt.id));
          await tx.update(callDispatchJobs).set({ state: "completed", completedAt: now, updatedAt: now }).where(eq(callDispatchJobs.id, job.id));
          await this.appendDispatchEventTx(tx, candidate.orgId, "call.dispatch.completed", call.id, {
            jobId: job.id, attemptId: attempt.id, attempt: attempt.sequence, reason: "call_already_ended",
          }, now);
          return "recovered" as const;
        }

        if (attempt.sequence >= job.maxAttempts) {
          await tx.update(callDispatchAttempts).set({ state: "dead_letter", failureCode: code, failureMessage: message, completedAt: now, updatedAt: now }).where(eq(callDispatchAttempts.id, attempt.id));
          await tx.update(callDispatchJobs).set({ state: "dead_letter", lastFailureCode: code, lastFailureMessage: message, deadLetteredAt: now, updatedAt: now }).where(eq(callDispatchJobs.id, job.id));
          await this.callService.transitionTx(tx, candidate.orgId, call.id, "ended", { actorType: "system", reason: "dispatch.lease_expired.max_attempts", endedReason: code, now });
          await this.appendDispatchEventTx(tx, candidate.orgId, "call.dispatch.dead_lettered", call.id, { jobId: job.id, attemptId: attempt.id, attempt: attempt.sequence, failureCode: code }, now);
          await this.appendAuditTx(tx, candidate.orgId, "call.dispatch.dead_lettered", call.id, { jobId: job.id, failureCode: code }, now);
          return "dead_letter" as const;
        }

        const nextEligibleAt = new Date(now.getTime() + computeRetryDelayMs(attempt.sequence));
        const scheduleExpired = call.scheduleLatestAt !== null && nextEligibleAt > call.scheduleLatestAt;
        if (scheduleExpired) {
          const scheduleCode = "schedule_window_expired";
          await tx.update(callDispatchAttempts).set({ state: "dead_letter", failureCode: scheduleCode, failureMessage: "The call schedule window ended before retry capacity became available.", completedAt: now, updatedAt: now }).where(eq(callDispatchAttempts.id, attempt.id));
          await tx.update(callDispatchJobs).set({ state: "dead_letter", lastFailureCode: scheduleCode, lastFailureMessage: "The call schedule window ended before retry capacity became available.", deadLetteredAt: now, updatedAt: now }).where(eq(callDispatchJobs.id, job.id));
          await this.callService.transitionTx(tx, candidate.orgId, call.id, "ended", { actorType: "system", reason: "dispatch.schedule_window_expired", endedReason: scheduleCode, now });
          await this.appendDispatchEventTx(tx, candidate.orgId, "call.dispatch.dead_lettered", call.id, {
            jobId: job.id, attemptId: attempt.id, attempt: attempt.sequence, failureCode: scheduleCode,
          }, now);
          await this.appendAuditTx(tx, candidate.orgId, "call.dispatch.dead_lettered", call.id, { jobId: job.id, failureCode: scheduleCode }, now);
          return "dead_letter" as const;
        }

        await tx.update(callDispatchAttempts).set({ state: "expired", failureCode: code, failureMessage: message, completedAt: now, updatedAt: now }).where(eq(callDispatchAttempts.id, attempt.id));
        await tx.update(callDispatchJobs).set({ state: "retry_wait", nextEligibleAt, lastFailureCode: code, lastFailureMessage: message, updatedAt: now }).where(eq(callDispatchJobs.id, job.id));
        await this.appendDispatchEventTx(tx, candidate.orgId, "call.dispatch.lease_expired", call.id, { jobId: job.id, attemptId: attempt.id, attempt: attempt.sequence, nextEligibleAt: nextEligibleAt.toISOString() }, now);
        return "recovered" as const;
      });
      if (outcome === "recovered") recovered += 1;
      if (outcome === "dead_letter") deadLettered += 1;
    }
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
        await tx.update(callDispatchAttempts).set({ state: "cancelled", completedAt: now, updatedAt: now }).where(eq(callDispatchAttempts.id, attempt.id));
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

  private async tryClaimOrganization(orgId: string, workerId: string, now: Date, leaseMs: number): Promise<DispatchClaim | null> {
    return this.database.db.transaction(async (tx) => {
      const [allocation] = await tx.select().from(organizationConcurrencyLimits).where(eq(organizationConcurrencyLimits.orgId, orgId)).limit(1).for("update");
      if (!allocation) return null;
      // Consuming a fairness turn even when saturated prevents one hot tenant from winning every poll.
      await tx.update(organizationConcurrencyLimits).set({ lastDispatchTurnAt: now, updatedAt: now }).where(eq(organizationConcurrencyLimits.orgId, orgId));

      const [usage] = await tx.select({ count: sql<number>`count(*)::int` }).from(callConcurrencyLeases).where(and(
        eq(callConcurrencyLeases.orgId, orgId), isNull(callConcurrencyLeases.releasedAt),
      ));
      if ((usage?.count ?? 0) >= allocation.concurrencyLimit) return null;

      const lockedRows = await tx.execute(sql`
        SELECT c.id AS call_id, j.id AS job_id
        FROM ${callDispatchJobs} j
        JOIN ${calls} c ON c.id = j.call_id AND c.org_id = j.org_id
        WHERE j.org_id = ${orgId}
          AND j.state IN ('pending', 'retry_wait')
          AND j.next_eligible_at <= ${now.toISOString()}
          AND j.attempt_count < j.max_attempts
          AND c.status IN ('scheduled', 'queued')
          AND c.type <> 'inboundPhoneCall'
        ORDER BY j.next_eligible_at ASC, j.created_at ASC, j.id ASC
        FOR UPDATE OF c SKIP LOCKED
        LIMIT 1
      `) as unknown as Array<{ call_id: string; job_id: string }>;
      const selected = lockedRows[0];
      if (!selected) return null;

      const [call] = await tx.select().from(calls).where(and(eq(calls.orgId, orgId), eq(calls.id, selected.call_id))).limit(1);
      const [job] = await tx.select().from(callDispatchJobs).where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.id, selected.job_id))).limit(1).for("update");
      if (!call || !job || !(["pending", "retry_wait"] as const).includes(job.state as "pending" | "retry_wait") || job.nextEligibleAt > now || job.attemptCount >= job.maxAttempts) return null;

      if (call.scheduleLatestAt && now > call.scheduleLatestAt) {
        await this.deadLetterBeforeLeaseTx(tx, call, job, workerId, "schedule_window_expired", "The call schedule window ended before dispatch capacity became available.", now);
        return null;
      }

      let [resolution] = await tx.select().from(callRuntimeResolutions).where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, call.id))).limit(1);
      if (call.status === "scheduled") {
        try {
          const runtime = await this.assistantRuntime.resolveTx(tx, orgId, call.assistantId, {
            source: "outbound",
            ...(call.assistantVersionRequested ? { assistantVersion: call.assistantVersionRequested as `v${number}` } : {}),
          });
          [resolution] = await tx.insert(callRuntimeResolutions).values(this.callService.runtimeResolutionValues(call.id, runtime, now)).returning();
          await this.callService.transitionTx(tx, orgId, call.id, "queued", {
            actorType: "system",
            reason: "dispatch.execution_eligible",
            resolvedAssistantVersionId: runtime.assistantVersionId,
            resolvedAssistantVersionLabel: runtime.assistantVersion,
            now,
          });
        } catch (error) {
          const code = error instanceof ApiError ? sanitizeDispatchFailureCode(error.code) : "runtime_resolution_failed";
          const message = sanitizeDispatchFailureMessage(error);
          await this.deadLetterBeforeLeaseTx(tx, call, job, workerId, code, message, now);
          return null;
        }
      } else if (!resolution) {
        // Upgrade recovery for Calls created by the pre-dispatch Call Core. Those queued rows
        // already froze an exact published Assistant version but predate the durable runtime
        // resolution table, so their Tool selection cannot be recovered byte-for-byte. Rehydrate
        // the exact Assistant version once at first eligibility and persist the selected immutable
        // Tool versions with an explicit warning. New post-0013 queued Calls can never reach this
        // branch because the deferred runtime constraint requires a resolution at commit.
        if (!call.resolvedAssistantVersionLabel || !call.resolvedAssistantVersionId) {
          await this.deadLetterBeforeLeaseTx(tx, call, job, workerId, "runtime_resolution_missing", "Queued Call has no durable exact runtime resolution.", now);
          return null;
        }
        try {
          const runtime = await this.assistantRuntime.resolveTx(tx, orgId, call.assistantId, {
            source: "outbound",
            assistantVersion: call.resolvedAssistantVersionLabel as `v${number}`,
          });
          const values = this.callService.runtimeResolutionValues(call.id, runtime, now);
          values.warnings = [
            ...(values.warnings as any[]),
            {
              code: "LEGACY_CALL_RUNTIME_REHYDRATED",
              message: "This queued Call predates durable Call runtime snapshots; its exact Assistant version was preserved and Tool versions were re-resolved during dispatcher migration recovery.",
            },
          ];
          [resolution] = await tx.insert(callRuntimeResolutions).values(values).returning();
        } catch (error) {
          const code = error instanceof ApiError ? sanitizeDispatchFailureCode(error.code) : "runtime_resolution_rehydration_failed";
          const message = sanitizeDispatchFailureMessage(error);
          await this.deadLetterBeforeLeaseTx(tx, call, job, workerId, code, message, now);
          return null;
        }
      }
      if (!resolution) throw new Error("Runtime resolution insert did not return a row.");

      const leaseToken = randomToken(32);
      const leaseTokenHash = sha256Hex(leaseToken);
      const leaseExpiresAt = new Date(now.getTime() + leaseMs);
      const sequence = job.attemptCount + 1;
      const attemptId = newId("callDispatchAttempt");
      const leaseId = newId("callConcurrencyLease");

      await tx.insert(callDispatchAttempts).values({
        id: attemptId, orgId, jobId: job.id, callId: call.id, sequence,
        state: "leased", workerId, leaseTokenHash, leaseStartedAt: now, leaseExpiresAt,
        createdAt: now, updatedAt: now,
      });
      await tx.update(callDispatchJobs).set({
        state: "leased", attemptCount: sequence, activeAttemptId: attemptId, leasedAt: now,
        lastFailureCode: null, lastFailureMessage: null, updatedAt: now,
      }).where(eq(callDispatchJobs.id, job.id));
      await tx.insert(callConcurrencyLeases).values({
        id: leaseId, orgId, jobId: job.id, attemptId, callId: call.id, workerId, leaseTokenHash,
        acquiredAt: now, expiresAt: leaseExpiresAt, lastHeartbeatAt: now, createdAt: now, updatedAt: now,
      });
      await this.appendDispatchEventTx(tx, orgId, "call.dispatch.leased", call.id, {
        jobId: job.id, attemptId, attempt: sequence, leaseExpiresAt: leaseExpiresAt.toISOString(),
      }, now);

      return {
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
      };
    });
  }

  private async deadLetterBeforeLeaseTx(tx: any, call: CallRow, job: DispatchJobRow, workerId: string, rawCode: string, rawMessage: string, now: Date): Promise<void> {
    const code = sanitizeDispatchFailureCode(rawCode);
    const message = sanitizeDispatchFailureMessage(rawMessage);
    const sequence = job.attemptCount + 1;
    const attemptId = newId("callDispatchAttempt");
    await tx.insert(callDispatchAttempts).values({
      id: attemptId, orgId: call.orgId, jobId: job.id, callId: call.id, sequence,
      state: "dead_letter", workerId, failureCode: code, failureMessage: message, completedAt: now,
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

  private async lockOwnershipTx(tx: any, job: DispatchJobRow, leaseToken: string, now: Date): Promise<{ attempt: DispatchAttemptRow; lease: ConcurrencyLeaseRow }> {
    if (!job.activeAttemptId || !(["leased", "dispatched"] as const).includes(job.state as "leased" | "dispatched")) {
      throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher lease is no longer current.");
    }
    const [attempt] = await tx.select().from(callDispatchAttempts).where(and(eq(callDispatchAttempts.jobId, job.id), eq(callDispatchAttempts.id, job.activeAttemptId))).limit(1).for("update");
    if (!attempt) throw new ApiError(409, "DISPATCH_LEASE_STALE", "The dispatcher attempt is no longer current.");
    const [lease] = await tx.select().from(callConcurrencyLeases).where(and(eq(callConcurrencyLeases.jobId, job.id), eq(callConcurrencyLeases.attemptId, attempt.id))).limit(1).for("update");
    if (!lease || lease.releasedAt || lease.expiresAt <= now) throw new ApiError(409, "DISPATCH_LEASE_EXPIRED", "The dispatcher lease has expired or been released.");
    const suppliedHash = sha256Hex(leaseToken);
    if (!constantTimeEqual(lease.leaseTokenHash, suppliedHash) || !constantTimeEqual(attempt.leaseTokenHash ?? "", suppliedHash)) {
      throw new ApiError(409, "DISPATCH_LEASE_NOT_OWNED", "The supplied lease token does not own this dispatcher attempt.");
    }
    return { attempt, lease };
  }

  private async releaseLeaseTx(tx: any, lease: ConcurrencyLeaseRow, reason: string, now: Date): Promise<void> {
    if (lease.releasedAt) return;
    await tx.update(callConcurrencyLeases).set({ releasedAt: now, releaseReason: reason.slice(0, 256), updatedAt: now })
      .where(and(eq(callConcurrencyLeases.id, lease.id), isNull(callConcurrencyLeases.releasedAt)));
  }

  private async appendDispatchEventTx(tx: any, orgId: string, eventType: string, callId: string, payload: Record<string, unknown>, now: Date): Promise<void> {
    await tx.insert(outboxEvents).values({
      id: newId("event"), orgId, eventType, aggregateType: "call", aggregateId: callId,
      // Deliberately only identifiers/numbers/safe failure codes. Lease tokens and failure messages
      // are never copied into the outbox.
      payload: { callId, ...payload }, createdAt: now,
    });
  }

  private async appendAuditTx(tx: any, orgId: string, action: string, callId: string, metadata: Record<string, unknown>, now: Date, actorType = "system", actorId?: string): Promise<void> {
    await tx.insert(auditEvents).values({
      id: newId("audit"), orgId, actorType, actorId: actorId ?? null,
      action, resourceType: "call", resourceId: callId, metadata, createdAt: now,
    });
  }

  private validateWorkerId(value: string): string {
    const workerId = value.trim();
    if (!workerId || workerId.length > 200 || /[\r\n\0]/.test(workerId)) throw Errors.validation({ workerId: "workerId must be 1-200 visible characters." });
    return workerId;
  }

  private validateLeaseMs(value: number): number {
    if (!Number.isInteger(value) || value < 1_000 || value > MAX_LEASE_EXTENSION_MS) throw Errors.validation({ leaseMs: `lease duration must be an integer between 1000 and ${MAX_LEASE_EXTENSION_MS} milliseconds.` });
    return value;
  }
}
