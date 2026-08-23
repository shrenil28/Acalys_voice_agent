import { afterEach, describe, expect, it } from "vitest";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  allocationUsage,
  closeDispatcherHarness,
  createDispatcherHarness,
  createTenant,
  createWebCall,
  dispatcherState,
  expireOwnershipLease,
  setConcurrencyLimit,
  waitUntilDatabaseTime,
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
    const claimedAt = new Date();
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
    const expiredAt = await expireOwnershipLease(harness, claim!.attemptId);
    const afterClaimExpiry = new Date(expiredAt.getTime() + 1);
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
    )).rejects.toMatchObject({ code: "DISPATCH_ALREADY_DISPATCHED" });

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
    const claimedAt = new Date();
    const claim = await harness.dispatcher.claimNext("worker.lifecycle-crash", {
      now: claimedAt,
      leaseMs: 1_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);

    await expireOwnershipLease(harness, claim!.attemptId);
    const staleCallerTime = new Date("2000-01-01T00:00:00.000Z");
    const outcomes = await Promise.all([
      harness.dispatcher.recoverExpired({ now: staleCallerTime }),
      harness.dispatcher.recoverExpired({ now: staleCallerTime }),
    ]);
    expect(outcomes.reduce((sum, outcome) => sum + outcome.recovered, 0)).toBe(1);
    expect(outcomes.reduce((sum, outcome) => sum + outcome.deadLettered, 0)).toBe(0);

    const recovered = await dispatcherState(harness, call.id);
    expect(recovered.job.state).toBe("retry_wait");
    expect(recovered.attempts).toHaveLength(1);
    expect(recovered.attempts[0].state).toBe("expired");
    expect(recovered.leases[0].released_at).not.toBeNull();
    expect(recovered.allocation.active_lease_count).toBe(0);
    expect(await harness.dispatcher.recoverExpired({ now: staleCallerTime })).toEqual({ recovered: 0, deadLettered: 0 });

    await harness.dispatcher.cancelCall(tenant.orgId, call.id, { actorType: "system", reason: "test.reaper_cleanup" }, new Date());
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

  it("completes exactly once under concurrent exact terminal replay", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "completion-replay");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 5_000);
    const claim = await harness.dispatcher.claimNext("worker.lifecycle-complete", {
      now: claimedAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);
    await harness.dispatcher.acknowledgeDispatched(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      "provider-completion-replay",
      new Date(claimedAt.getTime() + 1),
    );

    await expect(harness.dispatcher.reportCompletion(
      tenant.orgId,
      claim!.jobId,
      "wrong-token",
      { endedReason: "customer-ended-call" },
      new Date(claimedAt.getTime() + 2),
    )).rejects.toMatchObject({ code: "DISPATCH_LEASE_NOT_OWNED" });

    const completions = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      harness!.dispatcher.reportCompletion(
        tenant.orgId,
        claim!.jobId,
        claim!.leaseToken,
        { endedReason: "customer-ended-call" },
        new Date(claimedAt.getTime() + index + 3),
      )));
    expect(completions).toEqual(Array.from({ length: 8 }, () => ({
      state: "completed",
      endedReason: "customer-ended-call",
    })));

    const state = await dispatcherState(harness, call.id);
    expect(state.call.status).toBe("ended");
    expect(state.call.ended_reason).toBe("customer-ended-call");
    expect(state.job.state).toBe("completed");
    expect(state.attempts[0].state).toBe("completed");
    expect(state.leases[0].release_reason).toBe("call_ended");
    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 0, actual: 0 });

    const facts = await harness.sql<{ dispatch_events: number; audits: number }[]>`
      SELECT
        (SELECT count(*)::int FROM outbox_events
          WHERE aggregate_id = ${call.id} AND event_type = 'call.dispatch.completed') AS dispatch_events,
        (SELECT count(*)::int FROM audit_events
          WHERE resource_id = ${call.id} AND action = 'call.dispatch.completed') AS audits
    `;
    expect(facts[0]).toEqual({ dispatch_events: 1, audits: 1 });

    await expect(harness.dispatcher.reportCompletion(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      { endedReason: "provider-ended-call" },
      new Date(claimedAt.getTime() + 20),
    )).rejects.toMatchObject({ code: "DISPATCH_COMPLETION_CONFLICT" });
  });

  it("linearizes cancellation against worker completion and releases capacity once", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "completion-cancel-race");
    await setConcurrencyLimit(harness, tenant.orgId, 1);

    for (let index = 0; index < 8; index += 1) {
      const call = await createWebCall(harness, tenant);
      const claimedAt = new Date(Date.now() + 5_000 + (index * 100));
      const claim = await harness.dispatcher.claimNext(`worker.lifecycle-race-${index}`, {
        now: claimedAt,
        leaseMs: 30_000,
        candidateOrganizations: 1,
      });
      expect(claim?.callId).toBe(call.id);
      await harness.dispatcher.acknowledgeDispatched(
        tenant.orgId,
        claim!.jobId,
        claim!.leaseToken,
        `provider-race-${index}`,
        new Date(claimedAt.getTime() + 1),
      );

      const [cancelled, completed] = await Promise.allSettled([
        harness.dispatcher.cancelCall(
          tenant.orgId,
          call.id,
          { actorType: "user", actorId: "usr_race", reason: "test.cancel_completion_race" },
          new Date(claimedAt.getTime() + 2),
        ),
        harness.dispatcher.reportCompletion(
          tenant.orgId,
          claim!.jobId,
          claim!.leaseToken,
          { endedReason: "customer-ended-call" },
          new Date(claimedAt.getTime() + 2),
        ),
      ]);
      expect(cancelled.status).toBe("fulfilled");

      const state = await dispatcherState(harness, call.id);
      expect(state.call.status).toBe("ended");
      expect(["cancelled", "completed"]).toContain(state.job.state);
      expect(state.attempts[0].state).toBe(state.job.state);
      expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 0, actual: 0 });
      if (state.job.state === "completed") {
        expect(completed.status).toBe("fulfilled");
        expect(state.call.ended_reason).toBe("customer-ended-call");
      } else {
        expect(completed.status).toBe("rejected");
        expect(state.call.ended_reason).toBe("cancelled");
      }
    }
  });

  it("rejects completion before dispatch acknowledgement without releasing the claim", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "completion-before-ack");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 5_000);
    const claim = await harness.dispatcher.claimNext("worker.lifecycle-before-ack", {
      now: claimedAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);

    await expect(harness.dispatcher.reportCompletion(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      { endedReason: "customer-ended-call" },
      new Date(claimedAt.getTime() + 1),
    )).rejects.toMatchObject({ code: "DISPATCH_NOT_ACKNOWLEDGED" });
    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 1, actual: 1 });

    await harness.dispatcher.cancelCall(
      tenant.orgId,
      call.id,
      { actorType: "system", reason: "test.completion_before_ack_cleanup" },
      new Date(claimedAt.getTime() + 2),
    );
  });

  it("rejects raw-SQL resurrection of an expired lease and permanently revokes the old token", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "lost-lease-resurrection");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 1_000);
    const first = await harness.dispatcher.claimNext("worker.lifecycle-expired-owner", {
      now: claimedAt,
      leaseMs: 1_000,
      candidateOrganizations: 1,
    });
    expect(first?.callId).toBe(call.id);

    const expiredAt = new Date(Date.parse(first!.leaseExpiresAt) + 1);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.max(0, expiredAt.getTime() - Date.now()));
    });
    const forgedExpiry = new Date(expiredAt.getTime() + 60_000).toISOString();
    await expect(harness.sql`
      UPDATE call_concurrency_leases
      SET expires_at = ${forgedExpiry}, last_heartbeat_at = now(), updated_at = now()
      WHERE attempt_id = ${first!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`
      UPDATE call_dispatch_attempts
      SET lease_expires_at = ${forgedExpiry}, updated_at = now()
      WHERE id = ${first!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });
    await expect(harness.dispatcher.heartbeat(
      tenant.orgId,
      first!.jobId,
      first!.leaseToken,
      30_000,
      expiredAt,
    )).rejects.toMatchObject({ code: "DISPATCH_LEASE_EXPIRED" });

    expect(await harness.dispatcher.recoverExpired({ now: expiredAt })).toEqual({ recovered: 1, deadLettered: 0 });
    const recovered = await dispatcherState(harness, call.id);
    const secondAt = new Date(recovered.job.next_eligible_at);
    await waitUntilDatabaseTime(harness, secondAt);
    const second = await harness.dispatcher.claimNext("worker.lifecycle-new-owner", {
      now: secondAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(second).toMatchObject({ callId: call.id, attempt: 2 });
    await expect(harness.dispatcher.heartbeat(
      tenant.orgId,
      second!.jobId,
      first!.leaseToken,
      30_000,
      new Date(secondAt.getTime() + 1),
    )).rejects.toMatchObject({ code: "DISPATCH_LEASE_NOT_OWNED" });

    await harness.dispatcher.cancelCall(
      tenant.orgId,
      call.id,
      { actorType: "system", reason: "test.lost_lease_cleanup" },
      new Date(secondAt.getTime() + 2),
    );
  });

  it("keeps delayed heartbeat evidence monotonic and requires attempt/lease expiry agreement", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "heartbeat-authority");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date();
    const claim = await harness.dispatcher.claimNext("worker.lifecycle-heartbeat-authority", {
      now: claimedAt,
      leaseMs: 2_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);
    await harness.dispatcher.acknowledgeDispatched(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      "provider-heartbeat-authority",
      new Date(claimedAt.getTime() + 1),
    );

    const firstHeartbeatAt = new Date(claimedAt.getTime() + 10_000);
    const extended = await harness.dispatcher.heartbeat(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      2_500,
      firstHeartbeatAt,
    );
    const delayed = await harness.dispatcher.heartbeat(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      1_000,
      new Date(firstHeartbeatAt.getTime() - 5_000),
    );
    expect(delayed).toEqual(extended);

    const state = await dispatcherState(harness, call.id);
    const authoritativeHeartbeatAt = new Date(state.leases[0].last_heartbeat_at);
    expect(authoritativeHeartbeatAt.getTime()).toBeLessThan(firstHeartbeatAt.getTime());
    expect(authoritativeHeartbeatAt.getTime()).toBeGreaterThanOrEqual(claimedAt.getTime() - 5_000);
    expect(new Date(state.leases[0].expires_at).toISOString()).toBe(extended.leaseExpiresAt);
    expect(new Date(state.attempts[0].lease_expires_at).toISOString()).toBe(extended.leaseExpiresAt);
    await expect(harness.sql.begin(async (tx) => {
      await tx`
        UPDATE call_concurrency_leases
        SET expires_at = expires_at + interval '1 second', updated_at = now()
        WHERE attempt_id = ${claim!.attemptId}
      `;
    })).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`
      UPDATE call_concurrency_leases
      SET last_heartbeat_at = acquired_at - interval '1 second', updated_at = now()
      WHERE attempt_id = ${claim!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });

    const expiredAt = await expireOwnershipLease(harness, claim!.attemptId);
    await expect(harness.dispatcher.heartbeat(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      30_000,
      new Date(expiredAt.getTime() - 60_000),
    )).rejects.toMatchObject({ code: "DISPATCH_LEASE_EXPIRED" });
    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 1, actual: 1 });
    await harness.dispatcher.cancelCall(
      tenant.orgId,
      call.id,
      { actorType: "system", reason: "test.heartbeat_authority_cleanup" },
      new Date(expiredAt.getTime() + 1),
    );
  });
});
