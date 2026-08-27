import { afterEach, describe, expect, it } from "vitest";
import { StubCallTransportProvider } from "../../src/modules/calls/adapters/stub-call-transport-provider.js";
import { CallDispatchOrchestratorService } from "../../src/modules/calls/call-dispatch-orchestrator.service.js";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  closeDispatcherHarness,
  createDispatcherHarness,
  createTenant,
  createWebCall,
  dispatcherState,
  expireOwnershipLease,
  setConcurrencyLimit,
  waitUntilDatabaseTime,
} from "../helpers/dispatcher-phase1b21.js";

const FAST_CONFIG = {
  pollIntervalMs: 1, maxClaimsPerTick: 10, maxLocalInFlight: 10, maxConcurrentPerTick: 10,
  claimLeaseMs: 1_000, heartbeatExtensionMs: 30_000, notFoundDefinitiveThreshold: 3, maxUnconfirmedDwellMs: 300_000,
};

describe.sequential("Phase 1B.2.2B dispatch orchestrator", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it("drives a claimed Call from dispatch through completion in one runOnce pass, once the provider confirms completion", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-happy-path");
    const call = await createWebCall(harness, tenant);
    const transport = new StubCallTransportProvider();
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport);

    await orchestrator.runOnce("orchestrator.happy-1");
    let state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("dispatched");
    expect(state.attempts[0].transport_dispatch_attempted_at).not.toBeNull();
    expect(state.attempts[0].provider_dispatch_id).toBe(`stub-dispatch-${state.job.provider_idempotency_key}`);

    transport.scriptStatus(state.job.provider_idempotency_key, [{ status: "completed", endedReason: "stub_call_ended" }]);
    await orchestrator.runOnce("orchestrator.happy-1");
    state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("completed");
    expect(state.call.status).toBe("ended");
    expect(state.call.ended_reason).toBe("stub_call_ended");
  });

  it("moves Call truth to in-progress only after the acknowledged transport reports a live runtime", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-runtime-start");
    const call = await createWebCall(harness, tenant);
    const transport = new StubCallTransportProvider();
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport);

    await orchestrator.runOnce("orchestrator.runtime-start");
    let state = await dispatcherState(harness, call.id);
    expect(state.call.status).toBe("queued");
    transport.scriptStatus(state.job.provider_idempotency_key, [{ status: "in_progress" }]);
    await orchestrator.runOnce("orchestrator.runtime-start");
    state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("dispatched");
    expect(state.call.status).toBe("in-progress");
    expect(state.call.started_at).not.toBeNull();

    const startedAt = state.call.started_at;
    await orchestrator.runOnce("orchestrator.runtime-start");
    expect((await dispatcherState(harness, call.id)).call.started_at).toEqual(startedAt);
  });

  it("dead-letters immediately on a non-retryable dispatch failure", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-dispatch-failure");
    const call = await createWebCall(harness, tenant);
    const transport = new StubCallTransportProvider();
    const key = (await dispatcherState(harness, call.id)).job.provider_idempotency_key;
    transport.scriptDispatch(key, { outcome: "failed", retryable: false, code: "provider_rejected", message: "rejected" });
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport);

    await orchestrator.runOnce("orchestrator.dispatch-failure");
    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("dead_letter");
    expect(state.attempts[0].failure_code).toBe("provider_rejected");
  });

  it("resolves an ambiguous dispatch to completion, to failure, and to bounded not_found_definitive failure under a guaranteed-capability provider", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-ambiguous-guaranteed");

    const callA = await createWebCall(harness, tenant);
    const keyA = (await dispatcherState(harness, callA.id)).job.provider_idempotency_key;
    const transportA = new StubCallTransportProvider({ idempotentDispatch: "guaranteed" });
    transportA.scriptDispatch(keyA, { outcome: "ambiguous" });
    transportA.scriptStatus(keyA, [{ status: "completed", endedReason: "resolved_ambiguous" }]);
    const orchestratorA = new CallDispatchOrchestratorService(harness.dispatcher, transportA);
    await orchestratorA.runOnce("orchestrator.ambiguous-a-1");
    expect((await dispatcherState(harness, callA.id)).job.state).toBe("leased");
    await orchestratorA.runOnce("orchestrator.ambiguous-a-1");
    const stateA = await dispatcherState(harness, callA.id);
    expect(stateA.job.state).toBe("completed");
    expect(stateA.call.ended_reason).toBe("resolved_ambiguous");

    const callB = await createWebCall(harness, tenant);
    const keyB = (await dispatcherState(harness, callB.id)).job.provider_idempotency_key;
    const transportB = new StubCallTransportProvider({ idempotentDispatch: "guaranteed" });
    transportB.scriptDispatch(keyB, { outcome: "ambiguous" });
    transportB.scriptStatus(keyB, [{ status: "failed", retryable: true, code: "provider_lost", message: "lost" }]);
    const orchestratorB = new CallDispatchOrchestratorService(harness.dispatcher, transportB);
    await orchestratorB.runOnce("orchestrator.ambiguous-b-1");
    await orchestratorB.runOnce("orchestrator.ambiguous-b-1");
    expect((await dispatcherState(harness, callB.id)).job.state).toBe("retry_wait");

    const callC = await createWebCall(harness, tenant);
    const keyC = (await dispatcherState(harness, callC.id)).job.provider_idempotency_key;
    const transportC = new StubCallTransportProvider({ idempotentDispatch: "guaranteed" });
    transportC.scriptDispatch(keyC, { outcome: "ambiguous" });
    transportC.scriptStatus(keyC, [{ status: "not_found_definitive" }]);
    const orchestratorC = new CallDispatchOrchestratorService(harness.dispatcher, transportC, { ...FAST_CONFIG, notFoundDefinitiveThreshold: 2 });
    await orchestratorC.runOnce("orchestrator.ambiguous-c-1");
    await orchestratorC.runOnce("orchestrator.ambiguous-c-1");
    expect((await dispatcherState(harness, callC.id)).job.state).toBe("leased");
    await orchestratorC.runOnce("orchestrator.ambiguous-c-1");
    const stateC = await dispatcherState(harness, callC.id);
    expect(stateC.job.state).toBe("retry_wait");
    expect(stateC.attempts[0].failure_code).toBe("transport_status_unresolved");
  });

  it("blocks redispatch and requires reconciliation when idempotency is unsupported and a prior attempt's dispatch outcome was never resolved", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-unsupported-guard");
    const call = await createWebCall(harness, tenant);
    const key = (await dispatcherState(harness, call.id)).job.provider_idempotency_key;
    const transport = new StubCallTransportProvider({ idempotentDispatch: "unsupported" });
    transport.scriptDispatch(key, { outcome: "ambiguous" });
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport, FAST_CONFIG);
    await orchestrator.runOnce("orchestrator.unsupported-1");

    const claimedAttempt = (await dispatcherState(harness, call.id)).attempts[0];
    await expireOwnershipLease(harness, claimedAttempt.id);
    expect(await harness.dispatcher.recoverExpired({})).toEqual({ recovered: 1, deadLettered: 0 });
    const afterRecovery = await dispatcherState(harness, call.id);
    await waitUntilDatabaseTime(harness, new Date(afterRecovery.job.next_eligible_at));

    await orchestrator.runOnce("orchestrator.unsupported-2");
    const finalState = await dispatcherState(harness, call.id);
    expect(finalState.job.state).toBe("dead_letter");
    expect(finalState.attempts[1].failure_code).toBe("transport_reconciliation_required");
    expect(transport.dispatchedKeys.has(key)).toBe(true);
  });

  it("allows a guaranteed-capability provider to redispatch safely after the same unresolved-ambiguous scenario", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-guaranteed-redispatch");
    const call = await createWebCall(harness, tenant);
    const key = (await dispatcherState(harness, call.id)).job.provider_idempotency_key;
    const transport = new StubCallTransportProvider({ idempotentDispatch: "guaranteed" });
    transport.scriptDispatch(key, { outcome: "ambiguous" });
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport, FAST_CONFIG);
    await orchestrator.runOnce("orchestrator.guaranteed-1");

    const claimedAttempt = (await dispatcherState(harness, call.id)).attempts[0];
    await expireOwnershipLease(harness, claimedAttempt.id);
    expect(await harness.dispatcher.recoverExpired({})).toEqual({ recovered: 1, deadLettered: 0 });
    const afterRecovery = await dispatcherState(harness, call.id);
    await waitUntilDatabaseTime(harness, new Date(afterRecovery.job.next_eligible_at));

    await orchestrator.runOnce("orchestrator.guaranteed-2");
    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("leased");
    expect(state.attempts).toHaveLength(2);
    expect(state.attempts[1].transport_dispatch_attempted_at).not.toBeNull();
  });

  it("issues a status precheck before a best_effort-capability provider redispatches", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-best-effort-precheck");
    const call = await createWebCall(harness, tenant);
    const key = (await dispatcherState(harness, call.id)).job.provider_idempotency_key;
    const transport = new StubCallTransportProvider({ idempotentDispatch: "best_effort" });
    transport.scriptDispatch(key, { outcome: "ambiguous" });
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport, FAST_CONFIG);
    await orchestrator.runOnce("orchestrator.best-effort-1");

    const claimedAttempt = (await dispatcherState(harness, call.id)).attempts[0];
    await expireOwnershipLease(harness, claimedAttempt.id);
    expect(await harness.dispatcher.recoverExpired({})).toEqual({ recovered: 1, deadLettered: 0 });
    const afterRecovery = await dispatcherState(harness, call.id);
    await waitUntilDatabaseTime(harness, new Date(afterRecovery.job.next_eligible_at));

    transport.scriptStatus(key, [{ status: "completed", endedReason: "found_via_precheck" }]);
    await orchestrator.runOnce("orchestrator.best-effort-2");
    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("leased");
    expect(state.attempts).toHaveLength(2);
    expect(state.attempts[1].transport_dispatch_attempted_at).toBeNull();

    await orchestrator.runOnce("orchestrator.best-effort-2");
    const finalState = await dispatcherState(harness, call.id);
    expect(finalState.job.state).toBe("completed");
    expect(finalState.call.ended_reason).toBe("found_via_precheck");
  });

  it("lets two concurrent orchestrator instances race the same backlog without double-dispatch", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-concurrency");
    await setConcurrencyLimit(harness, tenant.orgId, 10);
    const calls = await Promise.all(Array.from({ length: 5 }, () => createWebCall(harness!, tenant)));
    const transport = new StubCallTransportProvider();
    const orchestratorA = new CallDispatchOrchestratorService(harness.dispatcher, transport);
    const orchestratorB = new CallDispatchOrchestratorService(harness.dispatcher, transport);

    await Promise.all([orchestratorA.runOnce("orchestrator.race-a"), orchestratorB.runOnce("orchestrator.race-b")]);

    for (const call of calls) {
      const state = await dispatcherState(harness, call.id);
      expect(state.attempts).toHaveLength(1);
      expect(state.job.state).toBe("dispatched");
    }
  });

  it("never calls transport.cancel() when an in-flight entry's heartbeat is rejected as stale", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-no-auto-cancel");
    const call = await createWebCall(harness, tenant);
    const transport = new StubCallTransportProvider();
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport);
    await orchestrator.runOnce("orchestrator.no-cancel-1");
    const claimed = (await dispatcherState(harness, call.id)).attempts[0];

    await harness.dispatcher.cancelCall(tenant.orgId, call.id, { actorType: "user", actorId: "usr_test" });

    await orchestrator.runOnce("orchestrator.no-cancel-1");
    expect(transport.cancelCalls).toHaveLength(0);
    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("cancelled");
    expect(claimed.id).toBe(state.attempts[0].id);
  });

  it("stops claiming once local in-flight capacity is reached", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-bounded-capacity");
    await setConcurrencyLimit(harness, tenant.orgId, 10);
    await Promise.all(Array.from({ length: 5 }, () => createWebCall(harness!, tenant)));
    const transport = new StubCallTransportProvider();
    const orchestrator = new CallDispatchOrchestratorService(harness.dispatcher, transport, { ...FAST_CONFIG, maxLocalInFlight: 2 });

    await orchestrator.runOnce("orchestrator.bounded-1");
    const rows = await harness.sql<{ id: string }[]>`SELECT id FROM calls WHERE org_id = ${tenant.orgId}`;
    const states = await Promise.all(rows.map((row) => dispatcherState(harness!, row.id)));
    expect(states.filter((state) => state.job.state === "dispatched")).toHaveLength(2);
  });

  it("never overlaps ticks even when a tick takes longer than the poll interval", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "orchestrator-non-overlapping");
    await createWebCall(harness, tenant);
    const transport = new StubCallTransportProvider();
    let concurrentTicks = 0;
    let maxObservedConcurrency = 0;
    const dispatcher = harness.dispatcher;
    const originalRecoverExpired = dispatcher.recoverExpired.bind(dispatcher);
    dispatcher.recoverExpired = async (...args: Parameters<typeof originalRecoverExpired>) => {
      concurrentTicks += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, concurrentTicks);
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      const result = await originalRecoverExpired(...args);
      concurrentTicks -= 1;
      return result;
    };
    const orchestrator = new CallDispatchOrchestratorService(dispatcher, transport, { ...FAST_CONFIG, pollIntervalMs: 10 });

    orchestrator.start("orchestrator.non-overlapping");
    await new Promise((resolve) => { setTimeout(resolve, 220); });
    orchestrator.stop();

    expect(maxObservedConcurrency).toBe(1);
  });
});
