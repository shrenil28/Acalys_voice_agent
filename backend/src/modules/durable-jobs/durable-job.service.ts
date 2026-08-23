import { Injectable } from "@nestjs/common";
import { and, asc, eq, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { durableJobs } from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { constantTimeEqual, randomToken, sha256Hex } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";

const DEFAULT_LEASE_MS = 30_000;
const MIN_LEASE_MS = 1_000;
const MAX_LEASE_MS = 5 * 60_000;
const WORKER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const LEASE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

type DurableJobRow = typeof durableJobs.$inferSelect;

export type DurableJobClaim = {
  jobId: string;
  orgId: string;
  kind: string;
  payload: Record<string, unknown>;
  attempt: number;
  leaseToken: string;
  leaseExpiresAt: string;
};

/** Same shape/tuning as call-dispatcher.service.ts's computeRetryDelayMs, duplicated rather than
 * imported: this module is domain-generic and importing from the Calls domain would be a
 * backwards coupling for a one-line pure function. */
export function computeDurableJobBackoffMs(
  attempt: number,
  options: { baseMs?: number; maxMs?: number; jitterRatio?: number; random?: () => number } = {},
): number {
  const baseMs = options.baseMs ?? 1_000;
  const maxMs = options.maxMs ?? 5 * 60_000;
  const jitterRatio = options.jitterRatio ?? 0.2;
  const random = options.random ?? Math.random;
  const exponent = Math.max(0, Math.min(30, attempt - 1));
  const bounded = Math.min(maxMs, baseMs * 2 ** exponent);
  const jitter = bounded * jitterRatio * ((random() * 2) - 1);
  return Math.min(maxMs, Math.max(0, Math.round(bounded + jitter)));
}

@Injectable()
export class DurableJobService {
  constructor(private readonly database: Database) {}

  async enqueue(orgId: string, kind: string, payload: Record<string, unknown>, options: { maxAttempts?: number; availableAt?: Date } = {}): Promise<{ jobId: string }> {
    if (!kind || kind.length > 128) throw Errors.validation({ kind: "kind must be 1-128 characters." });
    const maxAttempts = options.maxAttempts ?? 5;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
      throw Errors.validation({ maxAttempts: "maxAttempts must be an integer between 1 and 100." });
    }
    const id = newId("durableJob");
    await this.database.db.insert(durableJobs).values({
      id, orgId, kind, payload, maxAttempts,
      nextEligibleAt: options.availableAt ?? new Date(),
    });
    return { jobId: id };
  }

  async claimNext(kind: string | null, workerIdRaw: string, options: { leaseMs?: number } = {}): Promise<DurableJobClaim | null> {
    const workerId = this.validateWorkerId(workerIdRaw);
    const leaseMs = this.validateLeaseMs(options.leaseMs ?? DEFAULT_LEASE_MS);

    return this.database.db.transaction(async (tx) => {
      const lockedRows = await tx.execute(sql`
        WITH authority AS MATERIALIZED (SELECT clock_timestamp() AS now)
        SELECT id FROM durable_jobs
        CROSS JOIN authority
        WHERE (${kind}::text IS NULL OR kind = ${kind})
          AND state IN ('pending', 'retry_wait')
          AND next_eligible_at <= authority.now
        ORDER BY next_eligible_at ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      `);
      const locked = lockedRows[0] as { id?: string } | undefined;
      if (!locked?.id) return null;

      const [job] = await tx.select().from(durableJobs).where(eq(durableJobs.id, locked.id)).limit(1);
      if (!job) return null;

      const authorityNow = await this.databaseAuthorityNowTx(tx);
      const leaseToken = randomToken(32);
      const leaseTokenHash = sha256Hex(leaseToken);
      const leaseExpiresAt = new Date(authorityNow.getTime() + leaseMs);
      const attempt = job.attempts + 1;

      await tx.update(durableJobs).set({
        state: "leased", attempts: attempt, workerId, leaseTokenHash, leaseExpiresAt,
        lastErrorCode: null, lastErrorMessage: null, updatedAt: authorityNow,
      }).where(eq(durableJobs.id, job.id));

      return {
        jobId: job.id, orgId: job.orgId, kind: job.kind, payload: job.payload,
        attempt, leaseToken, leaseExpiresAt: leaseExpiresAt.toISOString(),
      };
    });
  }

  async heartbeat(orgId: string, jobId: string, leaseToken: string, extensionMs = DEFAULT_LEASE_MS): Promise<{ leaseExpiresAt: string }> {
    const extension = this.validateLeaseMs(extensionMs);
    try {
      return await this.database.db.transaction(async (tx) => {
        const ownership = await this.lockOwnershipTx(tx, orgId, jobId, leaseToken);
        const requested = new Date(ownership.authorityNow.getTime() + extension);
        const nextExpiry = requested > ownership.job.leaseExpiresAt! ? requested : ownership.job.leaseExpiresAt!;
        const [updated] = await tx.update(durableJobs).set({
          leaseExpiresAt: nextExpiry, updatedAt: ownership.authorityNow,
        }).where(eq(durableJobs.id, jobId)).returning();
        if (!updated) throw new ApiError(409, "DURABLE_JOB_LEASE_STALE", "The durable job lease is no longer current.");
        return { leaseExpiresAt: updated.leaseExpiresAt!.toISOString() };
      });
    } catch (error) {
      if (isPostgresConstraint(error, "23514", ["durable_jobs_expired_lease_renewal_chk"])) {
        throw new ApiError(409, "DURABLE_JOB_LEASE_EXPIRED", "The durable job lease expired before the heartbeat committed.");
      }
      throw error;
    }
  }

  async reportSuccess(orgId: string, jobId: string, leaseToken: string, result: Record<string, unknown> = {}): Promise<{ state: "succeeded" }> {
    return this.database.db.transaction(async (tx) => {
      const ownership = await this.lockOwnershipTx(tx, orgId, jobId, leaseToken);
      await tx.update(durableJobs).set({
        state: "succeeded", result, workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
        completedAt: ownership.authorityNow, updatedAt: ownership.authorityNow,
      }).where(eq(durableJobs.id, jobId));
      return { state: "succeeded" };
    });
  }

  async reportFailure(orgId: string, jobId: string, leaseToken: string, input: { code: string; message?: unknown; retryable: boolean }): Promise<{ state: "retry_wait" | "dead_letter"; nextEligibleAt?: string }> {
    const code = sanitizeCode(input.code);
    const message = sanitizeMessage(input.message ?? code);
    return this.database.db.transaction(async (tx) => {
      const ownership = await this.lockOwnershipTx(tx, orgId, jobId, leaseToken);
      const dead = !input.retryable || ownership.job.attempts >= ownership.job.maxAttempts;
      if (!dead) {
        const nextEligibleAt = new Date(ownership.authorityNow.getTime() + computeDurableJobBackoffMs(ownership.job.attempts));
        await tx.update(durableJobs).set({
          state: "retry_wait", nextEligibleAt, lastErrorCode: code, lastErrorMessage: message,
          workerId: null, leaseTokenHash: null, leaseExpiresAt: null, updatedAt: ownership.authorityNow,
        }).where(eq(durableJobs.id, jobId));
        return { state: "retry_wait", nextEligibleAt: nextEligibleAt.toISOString() };
      }
      await tx.update(durableJobs).set({
        state: "dead_letter", lastErrorCode: code, lastErrorMessage: message,
        workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
        completedAt: ownership.authorityNow, updatedAt: ownership.authorityNow,
      }).where(eq(durableJobs.id, jobId));
      return { state: "dead_letter" };
    });
  }

  async cancel(orgId: string, jobId: string): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const [job] = await tx.select().from(durableJobs).where(and(eq(durableJobs.orgId, orgId), eq(durableJobs.id, jobId))).limit(1).for("update");
      if (!job) throw Errors.notFound("durable_job");
      if (job.state === "succeeded" || job.state === "dead_letter" || job.state === "cancelled") return;
      const authorityNow = await this.databaseAuthorityNowTx(tx);
      await tx.update(durableJobs).set({
        state: "cancelled", workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
        completedAt: authorityNow, updatedAt: authorityNow,
      }).where(eq(durableJobs.id, jobId));
    });
  }

  async recoverExpired(options: { limit?: number } = {}): Promise<{ recovered: number; deadLettered: number }> {
    const limit = Math.max(1, Math.min(1000, options.limit ?? 100));
    const rows = await this.database.db.select({ id: durableJobs.id }).from(durableJobs)
      .where(and(eq(durableJobs.state, "leased"), sql`${durableJobs.leaseExpiresAt} <= clock_timestamp()`))
      .orderBy(asc(durableJobs.leaseExpiresAt), asc(durableJobs.id)).limit(limit)
      .for("update", { skipLocked: true });

    let recovered = 0;
    let deadLettered = 0;
    for (const candidate of rows) {
      const outcome = await this.database.db.transaction(async (tx) => {
        const [job] = await tx.select().from(durableJobs).where(eq(durableJobs.id, candidate.id)).limit(1).for("update");
        if (!job || job.state !== "leased" || !job.leaseExpiresAt) return "ignored" as const;
        const authorityNow = await this.databaseAuthorityNowTx(tx);
        if (job.leaseExpiresAt > authorityNow) return "ignored" as const;

        const code = "worker_lease_expired";
        const message = "Worker lease expired before the durable job was cleanly reported.";
        if (job.attempts >= job.maxAttempts) {
          await tx.update(durableJobs).set({
            state: "dead_letter", lastErrorCode: code, lastErrorMessage: message,
            workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
            completedAt: authorityNow, updatedAt: authorityNow,
          }).where(eq(durableJobs.id, job.id));
          return "dead_letter" as const;
        }
        const nextEligibleAt = new Date(authorityNow.getTime() + computeDurableJobBackoffMs(job.attempts));
        await tx.update(durableJobs).set({
          state: "retry_wait", nextEligibleAt, lastErrorCode: code, lastErrorMessage: message,
          workerId: null, leaseTokenHash: null, leaseExpiresAt: null, updatedAt: authorityNow,
        }).where(eq(durableJobs.id, job.id));
        return "recovered" as const;
      });
      if (outcome === "recovered") recovered += 1;
      if (outcome === "dead_letter") deadLettered += 1;
    }
    return { recovered, deadLettered };
  }

  private async lockOwnershipTx(tx: any, orgId: string, jobId: string, leaseTokenRaw: string): Promise<{ job: DurableJobRow; authorityNow: Date }> {
    const leaseToken = this.validateLeaseToken(leaseTokenRaw);
    const [job] = await tx.select().from(durableJobs).where(and(eq(durableJobs.orgId, orgId), eq(durableJobs.id, jobId))).limit(1).for("update");
    if (!job) throw Errors.notFound("durable_job");
    if (job.state !== "leased" || !job.leaseTokenHash || !job.leaseExpiresAt) {
      throw new ApiError(409, "DURABLE_JOB_LEASE_STALE", "The durable job lease is no longer current.");
    }
    const authorityNow = await this.databaseAuthorityNowTx(tx);
    if (job.leaseExpiresAt <= authorityNow) {
      throw new ApiError(409, "DURABLE_JOB_LEASE_EXPIRED", "The durable job lease has expired.");
    }
    const suppliedHash = sha256Hex(leaseToken);
    if (!constantTimeEqual(job.leaseTokenHash, suppliedHash)) {
      throw new ApiError(409, "DURABLE_JOB_LEASE_NOT_OWNED", "The supplied lease token does not own this durable job.");
    }
    return { job, authorityNow };
  }

  private async databaseAuthorityNowTx(tx: any): Promise<Date> {
    const clockRows = await tx.execute(sql`SELECT clock_timestamp() AS authority_now`);
    const clockRow = (clockRows.rows?.[0] ?? clockRows[0]) as { authority_now?: Date | string } | undefined;
    if (!clockRow?.authority_now) throw new Error("PostgreSQL did not return durable job authority time.");
    const authorityNow = clockRow.authority_now instanceof Date ? clockRow.authority_now : new Date(clockRow.authority_now);
    if (!Number.isFinite(authorityNow.getTime())) throw new Error("PostgreSQL returned an invalid durable job authority time.");
    return authorityNow;
  }

  private validateWorkerId(value: string): string {
    const workerId = typeof value === "string" ? value.trim() : "";
    if (!WORKER_ID_PATTERN.test(workerId)) {
      throw Errors.validation({ workerId: "workerId must be 1-128 safe ASCII characters and may contain letters, digits, '.', '_', ':', '@', '/', or '-'." });
    }
    return workerId;
  }

  private validateLeaseToken(value: string): string {
    if (!LEASE_TOKEN_PATTERN.test(value)) {
      throw new ApiError(409, "DURABLE_JOB_LEASE_NOT_OWNED", "The supplied lease token does not own this durable job.");
    }
    return value;
  }

  private validateLeaseMs(value: number): number {
    if (!Number.isInteger(value) || value < MIN_LEASE_MS || value > MAX_LEASE_MS) {
      throw Errors.validation({ leaseMs: `lease duration must be an integer between ${MIN_LEASE_MS} and ${MAX_LEASE_MS} milliseconds.` });
    }
    return value;
  }
}

function isPostgresConstraint(error: unknown, code: string, constraints: readonly string[]): boolean {
  if (typeof error !== "object" || error === null) return false;
  const target = "cause" in error && (error as any).cause ? (error as any).cause : error;
  return target.code === code && constraints.includes(target.constraint_name);
}

function sanitizeCode(input: unknown): string {
  const normalized = String(input ?? "job_failure").trim().replace(/[^A-Za-z0-9._:-]+/g, "_").slice(0, 128);
  return normalized || "job_failure";
}

function sanitizeMessage(input: unknown): string {
  const raw = input instanceof Error ? input.message : String(input ?? "job failed");
  return raw.replace(/[\r\n\0]+/g, " ").slice(0, 1000);
}
