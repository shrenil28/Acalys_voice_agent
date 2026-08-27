import type { runtimeSessions } from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { constantTimeEqual, sha256 } from "../../common/security/hashing.js";

const EXECUTION_OWNER_PATTERN = /^[A-Za-z0-9._:@/-]{1,128}$/;

export type RuntimeExecutionAuthority = {
  sessionId: string;
  attempt: number;
  workerId: string;
  jobId: string;
  leaseToken: string;
};

type RuntimeSessionRow = typeof runtimeSessions.$inferSelect;

/**
 * The single definition of runtime execution ownership.
 *
 * Extracted so the recording coordinator proves authority the same way the execution service
 * does. Two independent fence implementations would eventually disagree about what "this
 * worker owns the call" means, and the disagreement would surface as two workers both
 * believing they may drive the same recording.
 */
export function validateExecutionOwner(workerId: string, jobId: string): void {
  const invalidJobId = jobId.length < 1 || jobId.length > 512 || Array.from(jobId).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
  if (!EXECUTION_OWNER_PATTERN.test(workerId) || invalidJobId) {
    throw Errors.validation({ executionOwner: "Runtime worker and job identities have invalid shapes." });
  }
}

export function validateExecutionAuthority(authority: RuntimeExecutionAuthority): void {
  validateExecutionOwner(authority.workerId, authority.jobId);
  if (
    !Number.isInteger(authority.attempt)
    || authority.attempt < 1
    || authority.attempt > 1000
    || !/^[A-Za-z0-9_-]{43}$/.test(authority.leaseToken)
  ) {
    throw Errors.validation({ executionAuthority: "Runtime execution authority is malformed." });
  }
}

/**
 * Identity ownership only: the attempt, worker and job must be the ones this session recorded.
 * Used on terminal sessions, where the lease token has already been cleared but a late,
 * legitimate report from the owning worker still deserves an answer.
 */
export function assertHistoricalExecutionOwner(
  session: RuntimeSessionRow,
  authority: RuntimeExecutionAuthority,
): void {
  if (
    session.executionAttempt !== authority.attempt
    || session.executionWorkerId !== authority.workerId
    || session.executionJobId !== authority.jobId
  ) {
    throw new ApiError(409, "RUNTIME_EXECUTION_LEASE_STALE", "Runtime execution ownership changed.");
  }
}

/** Full ownership: identity AND a live, matching lease token. */
export function assertLiveExecutionOwner(
  session: RuntimeSessionRow,
  authority: RuntimeExecutionAuthority,
): void {
  assertHistoricalExecutionOwner(session, authority);
  if (
    session.state !== "active"
    || !session.executionLeaseTokenHash
    || !constantTimeEqual(session.executionLeaseTokenHash, sha256(authority.leaseToken))
  ) {
    throw new ApiError(409, "RUNTIME_EXECUTION_LEASE_STALE", "Runtime execution lease is no longer current.");
  }
}

/**
 * Whether a live worker currently holds this session.
 *
 * The reconciler's authority is precisely the negation of this: it may act only when no live
 * worker does. Expressed as one predicate so the two authority paths cannot drift into
 * overlapping, which would be the one condition under which both could drive a segment.
 */
export function hasLiveExecutionLease(session: RuntimeSessionRow, now: Date): boolean {
  return session.state === "active"
    && session.executionLeaseTokenHash !== null
    && session.executionLeaseExpiresAt !== null
    && session.executionLeaseExpiresAt > now;
}
