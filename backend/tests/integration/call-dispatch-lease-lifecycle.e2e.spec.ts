import { afterEach, describe, expect, it } from "vitest";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  allocationUsage,
  closeDispatcherHarness,
  createDispatcherHarness,
  createTenant,
  createWebCall,
  dispatcherState,
  setConcurrencyLimit,
} from "../helpers/dispatcher-phase1b21.js";

describe.sequential("Phase 1B.2.2 dispatcher lease lifecycle", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it("keeps dispatched runtime capacity after claim-token expiry until the Call terminates", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "dispatched-capacity");
    await setConcurrencyLimit(harness, tenant.orgId, 1);
    const running = await createWebCall(harness, tenant);
    const waiting = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 5_000);
    const claim = await harness.dispatcher.claimNext("worker.lifecycle-dispatched", {
      now: claimedAt,
      leaseMs: 1_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(running.id);

    await harness.dispatcher.acknowledgeDispatched(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      "provider-lifecycle-1",
      new Date(claimedAt.getTime() + 1),
    );
    const afterClaimExpiry = new Date(Date.parse(claim!.leaseExpiresAt) + 1);
    expect(await harness.dispatcher.recoverExpired({ now: afterClaimExpiry })).toEqual({ recovered: 0, deadLettered: 0 });

    const dispatched = await dispatcherState(harness, running.id);
    expect(dispatched.call.status).toBe("queued");
    expect(dispatched.job.state).toBe("dispatched");
    expect(dispatched.attempts[0].state).toBe("dispatched");
    expect(dispatched.leases[0].released_at).toBeNull();
    expect(dispatched.allocation.active_lease_count).toBe(1);
    expect(await harness.dispatcher.claimNext("worker.lifecycle-capacity-blocked", {
      now: afterClaimExpiry,
      candidateOrganizations: 1,
    })).toBeNull();

    await expect(harness.dispatcher.reportFailure(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      { code: "late_worker_failure", retryable: true },
      afterClaimExpiry,
    )).rejects.toMatchObject({ code: "DISPATCH_LEASE_EXPIRED" });

    await harness.dispatcher.cancelCall(
      tenant.orgId,
      running.id,
      { actorType: "system", reason: "test.runtime_terminal" },
      new Date(afterClaimExpiry.getTime() + 1),
    );
    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 0, actual: 0 });

    const replacement = await harness.dispatcher.claimNext("worker.lifecycle-replacement", {
      now: new Date(afterClaimExpiry.getTime() + 2),
      candidateOrganizations: 1,
    });
    expect(replacement?.callId).toBe(waiting.id);
    await harness.dispatcher.cancelCall(tenant.orgId, waiting.id, { actorType: "system" }, new Date(afterClaimExpiry.getTime() + 3));
  });

  it("lets concurrent reapers recover an expired pre-dispatch claim exactly once", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "double-reaper");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 5_000);
    const claim = await harness.dispatcher.claimNext("worker.lifecycle-crash", {
      now: claimedAt,
      leaseMs: 1_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);

    const afterClaimExpiry = new Date(Date.parse(claim!.leaseExpiresAt) + 1);
    const outcomes = await Promise.all([
      harness.dispatcher.recoverExpired({ now: afterClaimExpiry }),
      harness.dispatcher.recoverExpired({ now: afterClaimExpiry }),
    ]);
    expect(outcomes.reduce((sum, outcome) => sum + outcome.recovered, 0)).toBe(1);
    expect(outcomes.reduce((sum, outcome) => sum + outcome.deadLettered, 0)).toBe(0);

    const recovered = await dispatcherState(harness, call.id);
    expect(recovered.job.state).toBe("retry_wait");
    expect(recovered.attempts).toHaveLength(1);
    expect(recovered.attempts[0].state).toBe("expired");
    expect(recovered.leases[0].released_at).not.toBeNull();
    expect(recovered.allocation.active_lease_count).toBe(0);
    expect(await harness.dispatcher.recoverExpired({ now: afterClaimExpiry })).toEqual({ recovered: 0, deadLettered: 0 });

    await harness.dispatcher.cancelCall(tenant.orgId, call.id, { actorType: "system", reason: "test.reaper_cleanup" }, new Date(afterClaimExpiry.getTime() + 1));
  });

  it("linearizes concurrent exact acknowledgements and freezes the winning provider identity", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "ack-linearization");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 5_000);
    const claim = await harness.dispatcher.claimNext("worker.lifecycle-ack", {
      now: claimedAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);

    const acknowledgements = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      harness!.dispatcher.acknowledgeDispatched(
        tenant.orgId,
        claim!.jobId,
        claim!.leaseToken,
        "provider-execution-immutable",
        new Date(claimedAt.getTime() + index + 1),
      )));
    expect(acknowledgements).toEqual(Array.from({ length: 8 }, () => ({
      state: "dispatched",
      providerDispatchId: "provider-execution-immutable",
    })));

    const events = await harness.sql<{ count: number }[]>`
      SELECT count(*)::int AS count
      FROM outbox_events
      WHERE aggregate_id = ${call.id}
        AND event_type = 'call.dispatch.acknowledged'
    `;
    expect(events[0]?.count).toBe(1);

    await expect(harness.dispatcher.acknowledgeDispatched(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      undefined,
      new Date(claimedAt.getTime() + 20),
    )).rejects.toMatchObject({ code: "DISPATCH_ACK_CONFLICT" });

    await expect(harness.sql`
      UPDATE call_dispatch_attempts
      SET provider_dispatch_id = 'sql-forged-provider-id', updated_at = now()
      WHERE id = ${claim!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`
      UPDATE call_dispatch_jobs
      SET dispatched_at = dispatched_at + interval '1 second', updated_at = now()
      WHERE id = ${claim!.jobId}
    `).rejects.toMatchObject({ code: "23514" });

    await harness.dispatcher.cancelCall(
      tenant.orgId,
      call.id,
      { actorType: "system", reason: "test.ack_linearization_cleanup" },
      new Date(claimedAt.getTime() + 21),
    );
  });

  it("treats an acknowledged null provider identity as immutable replay input", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "ack-null-identity");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 5_000);
    const claim = await harness.dispatcher.claimNext("worker.lifecycle-ack-null", {
      now: claimedAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);

    await expect(harness.dispatcher.acknowledgeDispatched(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      undefined,
      new Date(claimedAt.getTime() + 1),
    )).resolves.toEqual({ state: "dispatched", providerDispatchId: null });
    await expect(harness.dispatcher.acknowledgeDispatched(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      "late-provider-identity",
      new Date(claimedAt.getTime() + 2),
    )).rejects.toMatchObject({ code: "DISPATCH_ACK_CONFLICT" });

    await harness.dispatcher.cancelCall(
      tenant.orgId,
      call.id,
      { actorType: "system", reason: "test.ack_null_cleanup" },
      new Date(claimedAt.getTime() + 3),
    );
  });
});
