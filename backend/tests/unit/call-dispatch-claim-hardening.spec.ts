import { describe, expect, it, vi } from "vitest";
import {
  CallDispatcherService,
  DispatchClaimFaultInjectedError,
  type ClaimFaultPoint,
} from "../../src/modules/calls/call-dispatcher.service.js";
import { callExecutionIdempotencyKey } from "../../src/modules/calls/call-dispatch-identity.js";

function serviceForPureBoundaryTests() {
  // Pure-boundary tests only: none of these dependencies is reachable from the methods under
  // test, and passing real ones would make a unit test boot half the container.
  return new CallDispatcherService({} as never, {} as never, {} as never, {} as never, {} as never);
}

describe("Phase 1B.2.1 dispatcher admission pure boundary", () => {
  it("uses one provider-neutral identity per Call and keeps it stable across retry attempts", () => {
    const callAFirst = callExecutionIdempotencyKey("call_A");
    const callARetry = callExecutionIdempotencyKey("call_A");
    const callB = callExecutionIdempotencyKey("call_B");
    expect(callAFirst).toBe(callARetry);
    expect(callB).not.toBe(callAFirst);
    for (const vendor of ["livekit", "twilio", "telnyx", "openai", "anthropic", "deepgram", "elevenlabs"]) {
      expect(callAFirst.toLowerCase()).not.toContain(vendor);
    }
  });

  it("accepts bounded safe worker identities and rejects whitespace/control/unbounded identities", () => {
    const service = serviceForPureBoundaryTests() as any;
    for (const accepted of ["worker-1", "worker.node_02", "region/us-east:pool@blue", "A".repeat(128)]) {
      expect(service.validateWorkerId(accepted)).toBe(accepted);
    }
    for (const rejected of ["", "   ", " worker with spaces ", "worker\nforged", "A".repeat(129), null, undefined]) {
      expect(() => service.validateWorkerId(rejected)).toThrow();
    }
  });

  it("validates lease ownership tokens before hashing/comparison to bound attacker-controlled work", () => {
    const service = serviceForPureBoundaryTests() as any;
    const valid = "A".repeat(43);
    expect(service.validateLeaseToken(valid)).toBe(valid);
    for (const rejected of ["", "short", "A".repeat(44), "A".repeat(42), `${"A".repeat(42)}+`, "token with space"]) {
      expect(() => service.validateLeaseToken(rejected)).toThrow();
    }
  });

  it("rejects invalid candidate windows, invalid clocks, and invalid lease durations before querying PostgreSQL", async () => {
    const service = serviceForPureBoundaryTests();
    for (const candidateOrganizations of [0, 257, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(service.claimNext("worker.valid", { candidateOrganizations })).rejects.toBeTruthy();
    }
    await expect(service.claimNext("worker.valid", { now: new Date(Number.NaN) })).rejects.toBeTruthy();
    for (const leaseMs of [0, 999, 300_001, 1.5, Number.NaN]) {
      await expect(service.claimNext("worker.valid", { leaseMs })).rejects.toBeTruthy();
    }
  });

  it("has deterministic rollback fault points for every claim-owned mutation boundary", () => {
    const service = serviceForPureBoundaryTests() as any;
    const points: ClaimFaultPoint[] = [
      "after_runtime_resolution",
      "after_call_transition",
      "after_attempt_insert",
      "after_job_lease_update",
      "before_capacity_lease_insert",
      "after_capacity_lease_insert",
    ];
    for (const point of points) {
      expect(() => service.injectClaimFault(point, point)).toThrow(DispatchClaimFaultInjectedError);
      expect(() => service.injectClaimFault(undefined, point)).not.toThrow();
    }
  });

  it("emits only low-cardinality admission dimensions and never an identity/token field", () => {
    const service = serviceForPureBoundaryTests() as any;
    const log = vi.spyOn(service.logger, "log").mockImplementation(() => undefined);
    for (const event of [
      "claim_success",
      "no_eligible_work",
      "organization_saturated",
      "fairness_candidate_skipped",
      "schedule_expired_before_admission",
      "runtime_resolution_failure_before_admission",
      "claim_transaction_rollback",
    ]) service.logAdmissionOutcome(event, 32);

    expect(log).toHaveBeenCalledTimes(7);
    for (const [payload] of log.mock.calls) {
      expect(payload).toEqual(expect.objectContaining({ component: "call_dispatch_admission", candidateWindow: 32 }));
      const serialized = JSON.stringify(payload).toLowerCase();
      for (const forbidden of [
        "orgid", "organizationid", "callid", "jobid", "attemptid", "workerid", "phonenumber",
        "leasetoken", "tokenhash", "credential", "password", "secret", "providerdispatchid",
      ]) expect(serialized).not.toContain(forbidden);
    }
  });
});
