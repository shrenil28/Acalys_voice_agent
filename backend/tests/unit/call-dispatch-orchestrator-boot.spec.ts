import { afterEach, describe, expect, it, vi } from "vitest";

describe("CallDispatchOrchestratorService production fail-closed boot", () => {
  afterEach(() => {
    vi.doUnmock("../../src/config/env.js");
    vi.resetModules();
  });

  it("refuses to start against the stub adapter in production", async () => {
    vi.doMock("../../src/config/env.js", () => ({ env: () => ({ NODE_ENV: "production" }) }));
    const { CallDispatchOrchestratorService } = await import("../../src/modules/calls/call-dispatch-orchestrator.service.js");
    const { StubCallTransportProvider } = await import("../../src/modules/calls/adapters/stub-call-transport-provider.js");
    const orchestrator = new CallDispatchOrchestratorService(
      {} as any,
      new StubCallTransportProvider(),
      { pollIntervalMs: 1000, maxClaimsPerTick: 1, maxLocalInFlight: 1, maxConcurrentPerTick: 1, claimLeaseMs: 1000, heartbeatExtensionMs: 1000, notFoundDefinitiveThreshold: 1, maxUnconfirmedDwellMs: 1000 },
    );
    expect(() => orchestrator.start("worker")).toThrow(/stub CallTransportProvider in production/);
    orchestrator.stop();
  });

  it("does not throw at construction time in production when execution is never started (control-plane-only boot)", async () => {
    vi.doMock("../../src/config/env.js", () => ({ env: () => ({ NODE_ENV: "production" }) }));
    const { CallDispatchOrchestratorService } = await import("../../src/modules/calls/call-dispatch-orchestrator.service.js");
    const { StubCallTransportProvider } = await import("../../src/modules/calls/adapters/stub-call-transport-provider.js");
    expect(() => new CallDispatchOrchestratorService(
      {} as any,
      new StubCallTransportProvider(),
      { pollIntervalMs: 1000, maxClaimsPerTick: 1, maxLocalInFlight: 1, maxConcurrentPerTick: 1, claimLeaseMs: 1000, heartbeatExtensionMs: 1000, notFoundDefinitiveThreshold: 1, maxUnconfirmedDwellMs: 1000 },
    )).not.toThrow();
  });

  it("starts normally against the stub outside production", async () => {
    vi.doMock("../../src/config/env.js", () => ({ env: () => ({ NODE_ENV: "development" }) }));
    const { CallDispatchOrchestratorService } = await import("../../src/modules/calls/call-dispatch-orchestrator.service.js");
    const { StubCallTransportProvider } = await import("../../src/modules/calls/adapters/stub-call-transport-provider.js");
    const orchestrator = new CallDispatchOrchestratorService(
      { recoverExpired: async () => ({ recovered: 0, deadLettered: 0 }), claimNext: async () => null } as any,
      new StubCallTransportProvider(),
      { pollIntervalMs: 1000, maxClaimsPerTick: 1, maxLocalInFlight: 1, maxConcurrentPerTick: 1, claimLeaseMs: 1000, heartbeatExtensionMs: 1000, notFoundDefinitiveThreshold: 1, maxUnconfirmedDwellMs: 1000 },
    );
    expect(() => orchestrator.start("worker")).not.toThrow();
    orchestrator.stop();
  });
});
