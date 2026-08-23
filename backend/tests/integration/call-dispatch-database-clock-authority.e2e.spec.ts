import type { Sql } from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import type { DispatchClaim } from "../../src/modules/calls/call-dispatcher.service.js";
import type { DispatcherHarness, DispatcherTenant } from "../helpers/dispatcher-phase1b21.js";
import {
  allocationUsage,
  closeDispatcherHarness,
  createDispatcherHarness,
  createTenant,
  createWebCall,
  dispatcherState,
  expireOwnershipLease,
  setConcurrencyLimit,
} from "../helpers/dispatcher-phase1b21.js";

const CROSSING_LEASE_MS = 2_000;
const VALID_LEASE_MS = 5_000;
const STALE_CALLER_TIME = new Date("2000-01-01T00:00:00.000Z");
const FUTURE_CALLER_TIME = new Date("2099-01-01T00:00:00.000Z");

type ClaimedCall = {
  tenant: DispatcherTenant;
  call: { id: string };
  claim: DispatchClaim;
};

type SettledOperation =
  | { status: "fulfilled"; value: unknown }
  | { status: "rejected"; reason: unknown };

async function createClaim(
  harness: DispatcherHarness,
  suffix: string,
  leaseMs = CROSSING_LEASE_MS,
): Promise<ClaimedCall> {
  const tenant = await createTenant(harness, suffix);
  await setConcurrencyLimit(harness, tenant.orgId, 1);
  const call = await createWebCall(harness, tenant);
  const claim = await harness.dispatcher.claimNext(`worker.database-clock-${suffix}`, {
    leaseMs,
    candidateOrganizations: 1,
  });
  expect(claim?.callId).toBe(call.id);
  return { tenant, call, claim: claim! };
}

async function lockOwnershipBoundary(
  sql: Sql,
  target: "call" | "job",
  claimed: ClaimedCall,
): Promise<void> {
  if (target === "call") {
    await sql`SELECT id FROM calls WHERE id = ${claimed.call.id} FOR UPDATE`;
    return;
  }
  await sql`SELECT id FROM call_dispatch_jobs WHERE id = ${claimed.claim.jobId} FOR UPDATE`;
}

async function invokeAcrossPostgresExpiry(
  harness: DispatcherHarness,
  claimed: ClaimedCall,
  lockTarget: "call" | "job",
  operation: () => Promise<unknown>,
): Promise<unknown> {
  let settledOperation: Promise<SettledOperation> | undefined;

  await harness.sql.begin(async (sql) => {
    await lockOwnershipBoundary(sql, lockTarget, claimed);
    const clock = await sql<{ authority_now: string; expires_at: string; valid: boolean }[]>`
      SELECT
        clock_timestamp()::text AS authority_now,
        expires_at::text AS expires_at,
        expires_at > clock_timestamp() AS valid
      FROM call_concurrency_leases
      WHERE attempt_id = ${claimed.claim.attemptId}
    `;
    expect(clock).toHaveLength(1);
    expect(clock[0]?.valid).toBe(true);

    // Attach both settlement handlers before releasing the database lock so an expected
    // rejection can never surface as an unhandled promise while PostgreSQL advances past expiry.
    settledOperation = operation().then(
      (value): SettledOperation => ({ status: "fulfilled", value }),
      (reason: unknown): SettledOperation => ({ status: "rejected", reason }),
    );

    await sql`
      SELECT pg_sleep(
        GREATEST(EXTRACT(EPOCH FROM (expires_at - clock_timestamp())), 0) + 0.2
      )
      FROM call_concurrency_leases
      WHERE attempt_id = ${claimed.claim.attemptId}
    `;
  });

  if (!settledOperation) throw new Error("ownership operation was not started");
  const settled = await settledOperation;
  expect(settled.status).toBe("rejected");
  if (settled.status !== "rejected") throw new Error("ownership operation unexpectedly committed");
  return settled.reason;
}

async function expectNoUnauthorizedEffects(
  harness: DispatcherHarness,
  claimed: ClaimedCall,
  expectedState: "leased" | "dispatched",
  acknowledgedEvents: 0 | 1,
): Promise<void> {
  const state = await dispatcherState(harness, claimed.call.id);
  expect(state.call.status).toBe("queued");
  expect(state.call.ended_at).toBeNull();
  expect(state.job.state).toBe(expectedState);
  expect(state.job.last_failure_code).toBeNull();
  expect(state.job.dead_lettered_at).toBeNull();
  expect(state.attempts).toHaveLength(1);
  expect(state.attempts[0].state).toBe(expectedState);
  expect(state.attempts[0].failure_code).toBeNull();
  expect(state.attempts[0].completed_at).toBeNull();
  expect(state.leases).toHaveLength(1);
  expect(state.leases[0].released_at).toBeNull();
  if (expectedState === "leased") {
    expect(state.job.dispatched_at).toBeNull();
    expect(state.attempts[0].provider_dispatch_id).toBeNull();
    expect(state.attempts[0].dispatched_at).toBeNull();
  }
  expect(await allocationUsage(harness, claimed.tenant.orgId)).toMatchObject({
    active_lease_count: 1,
    actual: 1,
  });

  const effects = await harness.sql<{
    acknowledged: number;
    failure_or_completion: number;
    terminal_audits: number;
  }[]>`
    SELECT
      (SELECT count(*)::int
       FROM outbox_events
       WHERE aggregate_id = ${claimed.call.id}
         AND event_type = 'call.dispatch.acknowledged') AS acknowledged,
      (SELECT count(*)::int
       FROM outbox_events
       WHERE aggregate_id = ${claimed.call.id}
         AND event_type IN (
           'call.dispatch.retry_scheduled',
           'call.dispatch.dead_lettered',
           'call.dispatch.completed'
         )) AS failure_or_completion,
      (SELECT count(*)::int
       FROM audit_events
       WHERE resource_id = ${claimed.call.id}
         AND action IN ('call.dispatch.dead_lettered', 'call.dispatch.completed')) AS terminal_audits
  `;
  expect(effects[0]).toEqual({
    acknowledged: acknowledgedEvents,
    failure_or_completion: 0,
    terminal_audits: 0,
  });
}

async function expectPostgresBoundedLease(harness: DispatcherHarness, attemptId: string): Promise<void> {
  const rows = await harness.sql<{ database_bounded: boolean; attempt_matches: boolean }[]>`
    SELECT
      lease.expires_at <= clock_timestamp() + interval '10 seconds' AS database_bounded,
      attempt.lease_expires_at = lease.expires_at AS attempt_matches
    FROM call_concurrency_leases lease
    JOIN call_dispatch_attempts attempt ON attempt.id = lease.attempt_id
    WHERE lease.attempt_id = ${attemptId}
  `;
  expect(rows).toEqual([{ database_bounded: true, attempt_matches: true }]);
}

describe.sequential("Phase 1B.2.2 dispatcher PostgreSQL clock ownership authority", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it("rejects an ACK that crosses actual lease expiry while waiting for the job lock", async () => {
    harness = await createDispatcherHarness();
    const claimed = await createClaim(harness, "ack-lock-crossing");

    const error = await invokeAcrossPostgresExpiry(harness, claimed, "job", () =>
      harness!.dispatcher.acknowledgeDispatched(
        claimed.tenant.orgId,
        claimed.claim.jobId,
        claimed.claim.leaseToken,
        "provider-too-late",
        STALE_CALLER_TIME,
      ));

    expect(error).toMatchObject({ code: "DISPATCH_LEASE_EXPIRED" });
    await expectNoUnauthorizedEffects(harness, claimed, "leased", 0);
  });

  it("uses PostgreSQL time when acquiring ownership even when the caller clock is far in the future", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "claim-future-caller");
    await setConcurrencyLimit(harness, tenant.orgId, 1);
    const call = await createWebCall(harness, tenant);

    const claim = await harness.dispatcher.claimNext("worker.database-clock-claim-future", {
      now: FUTURE_CALLER_TIME,
      leaseMs: VALID_LEASE_MS,
      candidateOrganizations: 1,
    });

    expect(claim?.callId).toBe(call.id);
    const ownership = await harness.sql<{
      database_bounded: boolean;
      attempt_matches: boolean;
      lease_started_matches: boolean;
    }[]>`
      SELECT
        lease.acquired_at >= clock_timestamp() - interval '10 seconds'
          AND lease.expires_at <= clock_timestamp() + interval '10 seconds' AS database_bounded,
        attempt.lease_expires_at = lease.expires_at AS attempt_matches,
        attempt.lease_started_at = lease.acquired_at AS lease_started_matches
      FROM call_concurrency_leases lease
      JOIN call_dispatch_attempts attempt ON attempt.id = lease.attempt_id
      WHERE lease.attempt_id = ${claim!.attemptId}
    `;
    expect(ownership).toEqual([{
      database_bounded: true,
      attempt_matches: true,
      lease_started_matches: true,
    }]);
    expect(Date.parse(claim!.leaseExpiresAt)).toBeLessThan(FUTURE_CALLER_TIME.getTime());
  });

  it("rejects a heartbeat that crosses actual lease expiry while waiting for the job lock", async () => {
    harness = await createDispatcherHarness();
    const claimed = await createClaim(harness, "heartbeat-lock-crossing");
    const before = await dispatcherState(harness, claimed.call.id);

    const error = await invokeAcrossPostgresExpiry(harness, claimed, "job", () =>
      harness!.dispatcher.heartbeat(
        claimed.tenant.orgId,
        claimed.claim.jobId,
        claimed.claim.leaseToken,
        30_000,
        STALE_CALLER_TIME,
      ));

    expect(error).toMatchObject({ code: "DISPATCH_LEASE_EXPIRED" });
    await expectNoUnauthorizedEffects(harness, claimed, "leased", 0);
    const after = await dispatcherState(harness, claimed.call.id);
    expect(after.leases[0].expires_at).toEqual(before.leases[0].expires_at);
    expect(after.leases[0].last_heartbeat_at).toEqual(before.leases[0].last_heartbeat_at);
    expect(after.attempts[0].lease_expires_at).toEqual(before.attempts[0].lease_expires_at);
  });

  it("rejects a failure report that crosses actual lease expiry while waiting for the Call lock", async () => {
    harness = await createDispatcherHarness();
    const claimed = await createClaim(harness, "failure-lock-crossing");

    const error = await invokeAcrossPostgresExpiry(harness, claimed, "call", () =>
      harness!.dispatcher.reportFailure(
        claimed.tenant.orgId,
        claimed.claim.jobId,
        claimed.claim.leaseToken,
        { code: "provider_timeout", message: "must not commit after expiry", retryable: true },
        STALE_CALLER_TIME,
      ));

    expect(error).toMatchObject({ code: "DISPATCH_LEASE_EXPIRED" });
    await expectNoUnauthorizedEffects(harness, claimed, "leased", 0);
  });

  it("rejects completion that crosses actual lease expiry while waiting for the Call lock", async () => {
    harness = await createDispatcherHarness();
    const claimed = await createClaim(harness, "completion-lock-crossing");
    await harness.dispatcher.acknowledgeDispatched(
      claimed.tenant.orgId,
      claimed.claim.jobId,
      claimed.claim.leaseToken,
      "provider-completion-too-late",
    );

    const error = await invokeAcrossPostgresExpiry(harness, claimed, "call", () =>
      harness!.dispatcher.reportCompletion(
        claimed.tenant.orgId,
        claimed.claim.jobId,
        claimed.claim.leaseToken,
        { endedReason: "customer-ended-call" },
        STALE_CALLER_TIME,
      ));

    expect(error).toMatchObject({ code: "DISPATCH_LEASE_EXPIRED" });
    await expectNoUnauthorizedEffects(harness, claimed, "dispatched", 1);
  });

  it("ignores a future caller Date when ACKing an actually valid lease", async () => {
    harness = await createDispatcherHarness();
    const claimed = await createClaim(harness, "ack-future-caller", VALID_LEASE_MS);

    await expect(harness.dispatcher.acknowledgeDispatched(
      claimed.tenant.orgId,
      claimed.claim.jobId,
      claimed.claim.leaseToken,
      "provider-database-time",
      FUTURE_CALLER_TIME,
    )).resolves.toEqual({
      state: "dispatched",
      providerDispatchId: "provider-database-time",
    });
    await expectPostgresBoundedLease(harness, claimed.claim.attemptId);
  });

  it("ignores a future caller Date when heartbeating an actually valid lease", async () => {
    harness = await createDispatcherHarness();
    const claimed = await createClaim(harness, "heartbeat-future-caller", VALID_LEASE_MS);

    await expect(harness.dispatcher.heartbeat(
      claimed.tenant.orgId,
      claimed.claim.jobId,
      claimed.claim.leaseToken,
      2_000,
      FUTURE_CALLER_TIME,
    )).resolves.toMatchObject({ leaseExpiresAt: expect.any(String) });
    await expectPostgresBoundedLease(harness, claimed.claim.attemptId);
  });

  it("ignores a future caller Date when reporting failure on an actually valid lease", async () => {
    harness = await createDispatcherHarness();
    const claimed = await createClaim(harness, "failure-future-caller", VALID_LEASE_MS);

    await expect(harness.dispatcher.reportFailure(
      claimed.tenant.orgId,
      claimed.claim.jobId,
      claimed.claim.leaseToken,
      { code: "provider_timeout", retryable: true },
      FUTURE_CALLER_TIME,
    )).resolves.toMatchObject({ state: "retry_wait", nextEligibleAt: expect.any(String) });

    const state = await dispatcherState(harness, claimed.call.id);
    expect(state.job.state).toBe("retry_wait");
    expect(state.attempts[0].state).toBe("retry_wait");
    expect(state.leases[0].release_reason).toBe("failure:provider_timeout");
    expect(await allocationUsage(harness, claimed.tenant.orgId)).toMatchObject({ active_lease_count: 0, actual: 0 });
    const timing = await harness.sql<{ database_bounded: boolean }[]>`
      SELECT next_eligible_at <= clock_timestamp() + interval '10 seconds' AS database_bounded
      FROM call_dispatch_jobs
      WHERE id = ${claimed.claim.jobId}
    `;
    expect(timing).toEqual([{ database_bounded: true }]);
  });

  it("uses PostgreSQL time instead of caller time when reaping expired ownership", async () => {
    harness = await createDispatcherHarness();
    const claimed = await createClaim(harness, "recovery-clock-authority", 1_000);

    await expect(harness.dispatcher.recoverExpired({ now: FUTURE_CALLER_TIME })).resolves.toEqual({
      recovered: 0,
      deadLettered: 0,
    });
    let state = await dispatcherState(harness, claimed.call.id);
    expect(state.job.state).toBe("leased");
    expect(state.attempts[0].state).toBe("leased");
    expect(state.leases[0].released_at).toBeNull();

    await expireOwnershipLease(harness, claimed.claim.attemptId);
    await expect(harness.dispatcher.recoverExpired({ now: STALE_CALLER_TIME })).resolves.toEqual({
      recovered: 1,
      deadLettered: 0,
    });

    state = await dispatcherState(harness, claimed.call.id);
    expect(state.job.state).toBe("retry_wait");
    expect(state.attempts[0].state).toBe("expired");
    expect(state.leases[0].release_reason).toBe("lease_expired");
    expect(await allocationUsage(harness, claimed.tenant.orgId)).toMatchObject({ active_lease_count: 0, actual: 0 });
    const timing = await harness.sql<{ database_bounded: boolean }[]>`
      SELECT
        attempt.completed_at <= clock_timestamp() + interval '10 seconds'
        AND job.next_eligible_at <= clock_timestamp() + interval '10 seconds' AS database_bounded
      FROM call_dispatch_attempts attempt
      JOIN call_dispatch_jobs job ON job.id = attempt.job_id
      WHERE attempt.id = ${claimed.claim.attemptId}
    `;
    expect(timing).toEqual([{ database_bounded: true }]);
  });

  it("ignores a future caller Date when completing an actually valid acknowledged lease", async () => {
    harness = await createDispatcherHarness();
    const claimed = await createClaim(harness, "completion-future-caller", VALID_LEASE_MS);
    await harness.dispatcher.acknowledgeDispatched(
      claimed.tenant.orgId,
      claimed.claim.jobId,
      claimed.claim.leaseToken,
      "provider-completion-database-time",
    );

    await expect(harness.dispatcher.reportCompletion(
      claimed.tenant.orgId,
      claimed.claim.jobId,
      claimed.claim.leaseToken,
      { endedReason: "customer-ended-call" },
      FUTURE_CALLER_TIME,
    )).resolves.toEqual({ state: "completed", endedReason: "customer-ended-call" });

    const state = await dispatcherState(harness, claimed.call.id);
    expect(state.call.status).toBe("ended");
    expect(state.job.state).toBe("completed");
    expect(state.attempts[0].state).toBe("completed");
    expect(state.leases[0].release_reason).toBe("call_ended");
    expect(await allocationUsage(harness, claimed.tenant.orgId)).toMatchObject({ active_lease_count: 0, actual: 0 });
    const timing = await harness.sql<{ database_bounded: boolean }[]>`
      SELECT ended_at <= clock_timestamp() + interval '10 seconds' AS database_bounded
      FROM calls
      WHERE id = ${claimed.call.id}
    `;
    expect(timing).toEqual([{ database_bounded: true }]);
  });
});
