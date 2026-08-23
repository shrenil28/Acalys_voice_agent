import { afterEach, describe, expect, it } from "vitest";
import {
  type ClaimFaultPoint,
  DispatchClaimFaultInjectedError,
} from "../../src/modules/calls/call-dispatcher.service.js";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  allocationUsage,
  closeDispatcherHarness,
  createDispatcherHarness,
  createTenant,
  createWebCall,
  dispatcherState,
  expireOwnershipLease,
  waitUntilDatabaseTime,
} from "../helpers/dispatcher-phase1b21.js";

const recoveryFaultPoints: ClaimFaultPoint[] = [
  "after_capacity_release",
  "after_attempt_expiration",
  "after_job_mutation",
  "after_retry_calculation",
  "before_recovery_commit",
];

describe.sequential("Phase 1B.2.2A dispatcher recovery hardening", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it.each(recoveryFaultPoints)(
    "rolls back every recovery-owned mutation at %s and leaves the job recoverable afterward",
    async (faultAt) => {
      harness = await createDispatcherHarness();
      const tenant = await createTenant(harness, `recovery-fault-${faultAt}`);
      const call = await createWebCall(harness, tenant);
      const claim = await harness.dispatcher.claimNext("worker.recovery-fault", { leaseMs: 1_000, candidateOrganizations: 1 });
      expect(claim?.callId).toBe(call.id);
      await expireOwnershipLease(harness, claim!.attemptId);

      await expect(harness.dispatcher.recoverExpired({ faultAt })).rejects.toBeInstanceOf(DispatchClaimFaultInjectedError);

      const rolledBack = await dispatcherState(harness, call.id);
      expect(rolledBack.job.state).toBe("leased");
      expect(rolledBack.job.active_attempt_id).toBe(claim!.attemptId);
      expect(rolledBack.attempts).toHaveLength(1);
      expect(rolledBack.attempts[0].state).toBe("leased");
      expect(rolledBack.attempts[0].completed_at).toBeNull();
      expect(rolledBack.leases).toHaveLength(1);
      expect(rolledBack.leases[0].released_at).toBeNull();
      expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 1, actual: 1 });

      const recovered = await harness.dispatcher.recoverExpired({});
      expect(recovered).toEqual({ recovered: 1, deadLettered: 0 });

      const state = await dispatcherState(harness, call.id);
      expect(state.job.state).toBe("retry_wait");
      expect(state.attempts).toHaveLength(1);
      expect(state.attempts[0].state).toBe("expired");
      expect(state.attempts[0].failure_cause).toBe("worker_lease_expired");
      expect(state.leases[0].released_at).not.toBeNull();
      expect(state.leases[0].release_reason).toBe("lease_expired");
      expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 0, actual: 0 });
    },
  );

  it("keeps a legitimate heartbeat unaffected by a concurrent recovery sweep that finds nothing expired yet", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "heartbeat-race-legit");
    const call = await createWebCall(harness, tenant);
    const claim = await harness.dispatcher.claimNext("worker.heartbeat-race-legit", { leaseMs: 10_000, candidateOrganizations: 1 });
    expect(claim?.callId).toBe(call.id);

    const [heartbeatResult, recoveryResult] = await Promise.all([
      harness.dispatcher.heartbeat(tenant.orgId, claim!.jobId, claim!.leaseToken, 10_000),
      harness.dispatcher.recoverExpired({}),
    ]);
    expect(recoveryResult).toEqual({ recovered: 0, deadLettered: 0 });

    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("leased");
    expect(state.leases[0].released_at).toBeNull();
    expect(new Date(state.leases[0].expires_at).toISOString()).toBe(heartbeatResult.leaseExpiresAt);
  });

  it("lets recovery win a race against a heartbeat on an already-expired lease, and the heartbeat fails safely", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "heartbeat-race-expired");
    const call = await createWebCall(harness, tenant);
    const claim = await harness.dispatcher.claimNext("worker.heartbeat-race-expired", { leaseMs: 1_000, candidateOrganizations: 1 });
    expect(claim?.callId).toBe(call.id);
    await expireOwnershipLease(harness, claim!.attemptId);

    const [heartbeat, recovery] = await Promise.allSettled([
      harness.dispatcher.heartbeat(tenant.orgId, claim!.jobId, claim!.leaseToken, 30_000),
      harness.dispatcher.recoverExpired({}),
    ]);

    // Heartbeat re-reads authoritative PostgreSQL time after acquiring its own row lock, so once
    // truly expired it can never succeed regardless of how the row-lock race with recovery lands.
    expect(heartbeat.status).toBe("rejected");
    expect((heartbeat as PromiseRejectedResult).reason).toMatchObject({ code: "DISPATCH_LEASE_EXPIRED" });
    expect(recovery.status).toBe("fulfilled");
    const recoveryValue = (recovery as PromiseFulfilledResult<{ recovered: number; deadLettered: number }>).value;
    expect(recoveryValue.deadLettered).toBe(0);
    expect(recoveryValue.recovered).toBeLessThanOrEqual(1);
    if (recoveryValue.recovered === 0) {
      // SKIP LOCKED lets recovery legitimately skip a row a concurrent (doomed) heartbeat is
      // still holding a lock on rather than block on it. The next sweep, uncontended, must still
      // reclaim it -- no expired work is ever silently lost.
      expect(await harness.dispatcher.recoverExpired({})).toEqual({ recovered: 1, deadLettered: 0 });
    }

    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("retry_wait");
    expect(state.attempts).toHaveLength(1);
    expect(state.attempts[0].state).toBe("expired");
    expect(state.leases).toHaveLength(1);
    expect(state.leases[0].released_at).not.toBeNull();
    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 0, actual: 0 });
  });

  it("never creates two active ownership generations when a new claim races an expiry recovery", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "recovery-claim-race");
    const call = await createWebCall(harness, tenant);
    const claim = await harness.dispatcher.claimNext("worker.recovery-claim-race-1", { leaseMs: 1_000, candidateOrganizations: 1 });
    expect(claim?.callId).toBe(call.id);
    await expireOwnershipLease(harness, claim!.attemptId);

    const [recovery, reclaim] = await Promise.all([
      harness.dispatcher.recoverExpired({}),
      harness.dispatcher.claimNext("worker.recovery-claim-race-2", { candidateOrganizations: 1 }),
    ]);
    expect(recovery).toEqual({ recovered: 1, deadLettered: 0 });
    // The job is either still 'leased' (invisible to claim admission) or has already moved to
    // 'retry_wait' with a future backoff eligibility: neither state is claimable yet, so no
    // second ownership generation can start while the first is being reclaimed.
    expect(reclaim).toBeNull();

    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("retry_wait");
    expect(state.job.attempt_count).toBe(1);
    expect(state.attempts).toHaveLength(1);
    expect(state.leases).toHaveLength(1);
    expect(state.leases[0].released_at).not.toBeNull();

    const nextEligibleAt = new Date(state.job.next_eligible_at);
    await waitUntilDatabaseTime(harness, nextEligibleAt);
    const second = await harness.dispatcher.claimNext("worker.recovery-claim-race-3", { candidateOrganizations: 1 });
    expect(second).toMatchObject({ callId: call.id, attempt: 2 });

    const finalState = await dispatcherState(harness, call.id);
    expect(finalState.attempts).toHaveLength(2);
    expect(finalState.leases).toHaveLength(2);
    expect(finalState.leases.filter((lease: { released_at: string | null }) => lease.released_at === null)).toHaveLength(1);
    await harness.dispatcher.cancelCall(tenant.orgId, call.id, { actorType: "system", reason: "test.recovery_claim_race_cleanup" });
  });
});
