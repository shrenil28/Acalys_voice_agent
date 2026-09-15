import { describe, expect, it } from "vitest";
import { StubCallTransportProvider } from "../../src/modules/calls/adapters/stub-call-transport-provider.js";

describe("StubCallTransportProvider", () => {
  it("defaults to a successful dispatch and immediate completion when unscripted", async () => {
    const stub = new StubCallTransportProvider();
    const result = await stub.dispatch({ attemptId: "a1", callId: "c1", orgId: "o1", providerIdempotencyKey: "k1", runtime: { assistantVersionId: "v", assistantVersion: "v1", toolVersions: [] } });
    expect(result).toMatchObject({ outcome: "dispatched" });
    const status = await stub.getStatus({ providerIdempotencyKey: "k1", providerDispatchId: (result as any).providerDispatchId });
    expect(status).toMatchObject({ status: "completed" });
  });

  it("replays a scripted dispatch outcome exactly once per configured key", async () => {
    const stub = new StubCallTransportProvider();
    stub.scriptDispatch("k2", { outcome: "ambiguous" });
    const result = await stub.dispatch({ attemptId: "a2", callId: "c2", orgId: "o1", providerIdempotencyKey: "k2", runtime: { assistantVersionId: "v", assistantVersion: "v1", toolVersions: [] } });
    expect(result).toEqual({ outcome: "ambiguous" });
  });

  it("advances through a scripted status sequence and holds on the final entry", async () => {
    const stub = new StubCallTransportProvider();
    stub.scriptStatus("k3", [{ status: "unknown" }, { status: "in_progress" }, { status: "completed", endedReason: "done" }]);
    expect(await stub.getStatus({ providerIdempotencyKey: "k3", providerDispatchId: null })).toEqual({ status: "unknown" });
    expect(await stub.getStatus({ providerIdempotencyKey: "k3", providerDispatchId: null })).toEqual({ status: "in_progress" });
    expect(await stub.getStatus({ providerIdempotencyKey: "k3", providerDispatchId: null })).toEqual({ status: "completed", endedReason: "done" });
    expect(await stub.getStatus({ providerIdempotencyKey: "k3", providerDispatchId: null })).toEqual({ status: "completed", endedReason: "done" });
  });

  it("records every cancel invocation and defaults to a cancelled outcome", async () => {
    const stub = new StubCallTransportProvider();
    const result = await stub.cancel({ providerIdempotencyKey: "k4", providerDispatchId: "d4" });
    expect(result).toEqual({ outcome: "cancelled" });
    expect(stub.cancelCalls).toEqual([{ providerIdempotencyKey: "k4", providerDispatchId: "d4" }]);
  });

  it("exposes its configured idempotency capability, defaulting to guaranteed", async () => {
    expect(new StubCallTransportProvider().capabilities).toEqual({ idempotentDispatch: "guaranteed", outboundPhone: "supported" });
    expect(new StubCallTransportProvider({ idempotentDispatch: "unsupported" }).capabilities).toEqual({ idempotentDispatch: "unsupported", outboundPhone: "supported" });
    // A test can model a deployment that cannot dial, which is what every real deployment is today.
    expect(new StubCallTransportProvider({ outboundPhone: "unsupported" }).capabilities.outboundPhone).toBe("unsupported");
  });
});
