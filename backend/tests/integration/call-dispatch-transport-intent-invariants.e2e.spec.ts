import { afterEach, describe, expect, it } from "vitest";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  closeDispatcherHarness,
  createDispatcherHarness,
  createTenant,
  createWebCall,
  dispatcherState,
  expireOwnershipLease,
  waitUntilDatabaseTime,
} from "../helpers/dispatcher-phase1b21.js";

describe.sequential("Phase 1B.2.2B transport dispatch intent invariants", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it("rejects direct-SQL intent recording on a non-leased attempt and rejects mutation after it is set", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "transport-intent-invariants");
    const call = await createWebCall(harness, tenant);
    const claim = await harness.dispatcher.claimNext("worker.transport-intent", { candidateOrganizations: 1 });
    expect(claim?.callId).toBe(call.id);

    // Never-set + not-leased: exercises the trigger's "leased-only" branch specifically.
    await harness.dispatcher.acknowledgeDispatched(tenant.orgId, claim!.jobId, claim!.leaseToken, "provider-x");
    await expect(harness.sql`
      UPDATE call_dispatch_attempts
      SET transport_dispatch_attempted_at = now(), updated_at = now()
      WHERE id = ${claim!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });

    const second = await createWebCall(harness, tenant);
    const secondClaim = await harness.dispatcher.claimNext("worker.transport-intent-2", { candidateOrganizations: 1 });
    expect(secondClaim?.callId).toBe(second.id);
    await harness.dispatcher.recordTransportDispatchIntent(tenant.orgId, secondClaim!.jobId, secondClaim!.leaseToken);
    const state = await dispatcherState(harness, second.id);
    expect(state.attempts[0].transport_dispatch_attempted_at).not.toBeNull();

    // Already-set: exercises the trigger's "immutable once recorded" branch.
    await expect(harness.sql`
      UPDATE call_dispatch_attempts
      SET transport_dispatch_attempted_at = now(), updated_at = now()
      WHERE id = ${secondClaim!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });

    await harness.dispatcher.acknowledgeDispatched(tenant.orgId, secondClaim!.jobId, secondClaim!.leaseToken, "provider-y");
    await expect(harness.sql`
      UPDATE call_dispatch_attempts
      SET transport_dispatch_attempted_at = NULL, updated_at = now()
      WHERE id = ${secondClaim!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("translates a state-authority conflict on recordTransportDispatchIntent into a clean ApiError", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "transport-intent-state-conflict");
    const call = await createWebCall(harness, tenant);
    const claim = await harness.dispatcher.claimNext("worker.transport-intent-conflict", { candidateOrganizations: 1 });
    expect(claim?.callId).toBe(call.id);

    await harness.dispatcher.acknowledgeDispatched(tenant.orgId, claim!.jobId, claim!.leaseToken, "provider-z");
    await expect(
      harness.dispatcher.recordTransportDispatchIntent(tenant.orgId, claim!.jobId, claim!.leaseToken),
    ).rejects.toMatchObject({ code: "DISPATCH_LEASE_STALE" });
  });

  it("recordTransportDispatchIntent is idempotent and rejects a wrong/expired lease token", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "transport-intent-idempotent");
    const call = await createWebCall(harness, tenant);
    const claim = await harness.dispatcher.claimNext("worker.transport-intent-idem", { candidateOrganizations: 1 });
    expect(claim?.callId).toBe(call.id);

    await harness.dispatcher.recordTransportDispatchIntent(tenant.orgId, claim!.jobId, claim!.leaseToken);
    await harness.dispatcher.recordTransportDispatchIntent(tenant.orgId, claim!.jobId, claim!.leaseToken);
    const state = await dispatcherState(harness, call.id);
    expect(state.attempts).toHaveLength(1);

    await expect(
      harness.dispatcher.recordTransportDispatchIntent(tenant.orgId, claim!.jobId, "wrong-token"),
    ).rejects.toMatchObject({ code: "DISPATCH_LEASE_NOT_OWNED" });
  });

  it("reads the preceding attempt's transport state, or null when there is none", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "transport-intent-preceding");
    const call = await createWebCall(harness, tenant);
    const first = await harness.dispatcher.claimNext("worker.transport-preceding-1", { leaseMs: 1_000, candidateOrganizations: 1 });
    expect(first?.callId).toBe(call.id);
    expect(await harness.dispatcher.getPrecedingAttemptTransportState(tenant.orgId, first!.jobId, 1)).toBeNull();

    await harness.dispatcher.recordTransportDispatchIntent(tenant.orgId, first!.jobId, first!.leaseToken);
    await expireOwnershipLease(harness, first!.attemptId);
    expect(await harness.dispatcher.recoverExpired({})).toEqual({ recovered: 1, deadLettered: 0 });

    const state = await dispatcherState(harness, call.id);
    await waitUntilDatabaseTime(harness, new Date(state.job.next_eligible_at));
    const second = await harness.dispatcher.claimNext("worker.transport-preceding-2", { candidateOrganizations: 1 });
    expect(second).toMatchObject({ callId: call.id, attempt: 2 });

    expect(await harness.dispatcher.getPrecedingAttemptTransportState(tenant.orgId, second!.jobId, 2)).toEqual({
      transportDispatchAttempted: true,
      state: "expired",
    });
  });
});
