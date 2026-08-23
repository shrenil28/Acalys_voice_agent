import { describe, expect, it } from "vitest";
import { canTransitionCall } from "../../src/modules/calls/call-state-machine.js";

describe("Call state machine", () => {
  it("allows the documented forward lifecycle and failure/end exits", () => {
    expect(canTransitionCall("scheduled", "queued")).toBe(true);
    expect(canTransitionCall("queued", "ringing")).toBe(true);
    expect(canTransitionCall("queued", "in-progress")).toBe(true);
    expect(canTransitionCall("ringing", "in-progress")).toBe(true);
    expect(canTransitionCall("in-progress", "forwarding")).toBe(true);
    expect(canTransitionCall("forwarding", "in-progress")).toBe(true);
    for (const state of ["scheduled", "queued", "ringing", "in-progress", "forwarding"] as const) {
      expect(canTransitionCall(state, "ended")).toBe(true);
    }
  });

  it("makes ended terminal and forbids lifecycle skipping that runtime has not observed", () => {
    expect(canTransitionCall("ended", "queued")).toBe(false);
    expect(canTransitionCall("scheduled", "ringing")).toBe(false);
    expect(canTransitionCall("ringing", "forwarding")).toBe(false);
  });
});
