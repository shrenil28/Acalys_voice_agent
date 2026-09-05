import { deriveArtifactId } from "../artifacts/derived-identity.js";

/**
 * The logical identity of one handoff INVOCATION, and the arrival row it produces.
 *
 * The distinction this exists to preserve:
 *
 *   handoff_number   the structural sequence of a prepared/completed handoff
 *   operation id     the resolution attempt, which may legitimately exist BEFORE any boundary
 *
 * An arrival is frozen after the destination resolves and before the structural boundary is
 * prepared, so a Call can abort in between and leave an arrival with no boundary at all. Keying
 * the arrival on `handoffNumber` would then collide: the next legitimate handoff resolves a
 * DIFFERENT destination while `handoffsSoFar + 1` is still the same value, forcing a choice
 * between reusing the orphan's destination and overwriting immutable history. Neither is
 * acceptable, so identity comes from the invocation instead.
 *
 * `toolCallId` is the model's own tool-call identifier. It distinguishes a genuinely new handoff
 * invocation, and `handoffGeneration` binds that invocation to the source conversation visit so
 * the same id could never span two generations.
 *
 * `executionAttempt` is deliberately NOT part of this. Worker recovery must never turn one
 * logical arrival into two, so execution ownership answers "may this worker commit?" while the
 * operation id answers "which logical handoff does this fact belong to?" -- separate questions.
 */
export function deriveArrivalOperationId(input: {
  orgId: string;
  callId: string;
  sourceHandoffGeneration: number;
  toolCallId: string;
}): string {
  assertGeneration(input.sourceHandoffGeneration);
  return deriveArtifactId("cao", "acalys.handoff.arrival.operation.v1", [
    input.orgId,
    input.callId,
    String(input.sourceHandoffGeneration),
    input.toolCallId,
  ]);
}

/**
 * The row identity, derived from the same tuple under a different domain.
 *
 * Same separation as the boundary and its context snapshot: two rows describing one handoff must
 * not share a derivation domain, or either identity used to look the other up would collide.
 */
export function deriveArrivalId(input: {
  orgId: string;
  callId: string;
  sourceHandoffGeneration: number;
  toolCallId: string;
}): string {
  assertGeneration(input.sourceHandoffGeneration);
  return deriveArtifactId("cra", "acalys.handoff.arrival.row.v1", [
    input.orgId,
    input.callId,
    String(input.sourceHandoffGeneration),
    input.toolCallId,
  ]);
}

function assertGeneration(generation: number): void {
  if (!Number.isInteger(generation) || generation < 0) {
    throw new Error("A handoff generation must be a non-negative integer.");
  }
}

/**
 * The arrival semantics a Call is admitted under, stamped once at admission.
 *
 * Recorded so a completed boundary with no arrival can be read correctly: expected for a Call
 * that predates arrival truth, a gap in the record for one admitted under it. Inferring that
 * from whether any arrivals exist would let a future write regression pass as a historical Call.
 */
export const ARRIVAL_TRUTH_VERSION = 1;
