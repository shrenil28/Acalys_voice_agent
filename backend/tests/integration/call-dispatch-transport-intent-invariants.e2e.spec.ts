import { afterEach, describe, expect, it } from "vitest";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  closeDispatcherHarness,
  createDispatcherHarness,
  createTenant,
  createWebCall,
  dispatcherState,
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

    await harness.dispatcher.recordTransportDispatchIntent(tenant.orgId, claim!.jobId, claim!.leaseToken);
    const state = await dispatcherState(harness, call.id);
    expect(state.attempts[0].transport_dispatch_attempted_at).not.toBeNull();

    await expect(harness.sql`
      UPDATE call_dispatch_attempts
      SET transport_dispatch_attempted_at = now(), updated_at = now()
      WHERE id = ${claim!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });

    await harness.dispatcher.acknowledgeDispatched(tenant.orgId, claim!.jobId, claim!.leaseToken, "provider-x");
    await expect(harness.sql`
      UPDATE call_dispatch_attempts
      SET transport_dispatch_attempted_at = NULL, updated_at = now()
      WHERE id = ${claim!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });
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
});
