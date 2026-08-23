import { describe, expect, it } from "vitest";
import {
  evaluateNotFoundDefinitiveThreshold,
  requiresStatusPrecheckBeforeRedispatch,
  shouldBlockRedispatch,
} from "../../src/modules/calls/call-dispatch-orchestrator-decisions.js";

describe("shouldBlockRedispatch", () => {
  it("blocks only when unsupported, attempted, and the preceding attempt expired unresolved", () => {
    expect(shouldBlockRedispatch("unsupported", { transportDispatchAttempted: true, state: "expired" })).toBe(true);
    expect(shouldBlockRedispatch("guaranteed", { transportDispatchAttempted: true, state: "expired" })).toBe(false);
    expect(shouldBlockRedispatch("best_effort", { transportDispatchAttempted: true, state: "expired" })).toBe(false);
    expect(shouldBlockRedispatch("unsupported", { transportDispatchAttempted: false, state: "expired" })).toBe(false);
    expect(shouldBlockRedispatch("unsupported", { transportDispatchAttempted: true, state: "dead_letter" })).toBe(false);
    expect(shouldBlockRedispatch("unsupported", null)).toBe(false);
  });
});

describe("requiresStatusPrecheckBeforeRedispatch", () => {
  it("requires a precheck only for best_effort under the same unresolved-prior-attempt condition", () => {
    expect(requiresStatusPrecheckBeforeRedispatch("best_effort", { transportDispatchAttempted: true, state: "expired" })).toBe(true);
    expect(requiresStatusPrecheckBeforeRedispatch("guaranteed", { transportDispatchAttempted: true, state: "expired" })).toBe(false);
    expect(requiresStatusPrecheckBeforeRedispatch("unsupported", { transportDispatchAttempted: true, state: "expired" })).toBe(false);
    expect(requiresStatusPrecheckBeforeRedispatch("best_effort", null)).toBe(false);
  });
});

describe("evaluateNotFoundDefinitiveThreshold", () => {
  it("only fails once the consecutive count reaches the threshold", () => {
    expect(evaluateNotFoundDefinitiveThreshold(1, 3)).toBe("continue");
    expect(evaluateNotFoundDefinitiveThreshold(2, 3)).toBe("continue");
    expect(evaluateNotFoundDefinitiveThreshold(3, 3)).toBe("fail");
    expect(evaluateNotFoundDefinitiveThreshold(4, 3)).toBe("fail");
  });
});
