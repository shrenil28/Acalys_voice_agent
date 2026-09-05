import { describe, expect, it } from "vitest";
import {
  deriveArrivalId, deriveArrivalOperationId,
} from "../../src/modules/runtime/arrivals/arrival-identity.js";

/**
 * Arrival identity comes from the handoff INVOCATION, never from the structural sequence.
 *
 * The defect this prevents: an arrival is frozen before the boundary is prepared, so an aborted
 * handoff leaves an arrival with no boundary and `handoffsSoFar + 1` unchanged. Identified by
 * handoff number, the next legitimate handoff would collide with that orphan and be forced
 * either to reuse its destination or to overwrite immutable history.
 */

const BASE = {
  orgId: "org_1", callId: "call_1", sourceHandoffGeneration: 2, toolCallId: "tc-1",
} as const;

describe("deriveArrivalOperationId", () => {
  it("is stable for the same tuple", () => {
    expect(deriveArrivalOperationId(BASE)).toBe(deriveArrivalOperationId({ ...BASE }));
  });

  it("distinguishes a genuinely new model invocation", () => {
    // A later tool call is a NEW logical handoff, even to the same destination from the same
    // member -- not a retry of the earlier one.
    expect(deriveArrivalOperationId({ ...BASE, toolCallId: "tc-2" }))
      .not.toBe(deriveArrivalOperationId(BASE));
  });

  it("distinguishes the same tool call id across source generations", () => {
    expect(deriveArrivalOperationId({ ...BASE, sourceHandoffGeneration: 3 }))
      .not.toBe(deriveArrivalOperationId(BASE));
  });

  it("is independent of the execution attempt", () => {
    // THE rule that keeps ownership out of logical identity. There is no executionAttempt
    // parameter at all, so a future worker-recovery implementation cannot accidentally make one
    // logical arrival into two. This test exists to fail if the signature ever grows one.
    expect(Object.keys(BASE).includes("executionAttempt")).toBe(false);
    expect(deriveArrivalOperationId.length).toBe(1);
  });

  it("separates orgs and Calls", () => {
    expect(deriveArrivalOperationId({ ...BASE, orgId: "org_2" })).not.toBe(deriveArrivalOperationId(BASE));
    expect(deriveArrivalOperationId({ ...BASE, callId: "call_2" })).not.toBe(deriveArrivalOperationId(BASE));
  });

  it("cannot be confused with the row identity it accompanies", () => {
    // Two rows describing one handoff. Sharing a derivation domain would collide the moment
    // either identity were used to look the other up.
    expect(deriveArrivalOperationId(BASE)).not.toBe(deriveArrivalId(BASE));
  });

  it("shapes like every other Acalys identity", () => {
    expect(deriveArrivalOperationId(BASE)).toMatch(/^cao_[0-9a-hjkmnp-tv-z]{26}$/);
    expect(deriveArrivalId(BASE)).toMatch(/^cra_[0-9a-hjkmnp-tv-z]{26}$/);
  });

  it("refuses a generation that is not a non-negative integer", () => {
    for (const generation of [-1, 1.5, Number.NaN]) {
      expect(() => deriveArrivalOperationId({ ...BASE, sourceHandoffGeneration: generation })).toThrow();
    }
  });

  it("cannot be collided by moving a separator into a component", () => {
    // deriveArtifactId joins on a space and rejects components containing one, so the classic
    // concatenation collision is unrepresentable rather than merely unlikely.
    expect(() => deriveArrivalOperationId({ ...BASE, toolCallId: "tc 1" })).toThrow();
  });
});
