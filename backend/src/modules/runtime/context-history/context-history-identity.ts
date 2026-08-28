import { deriveArtifactId } from "../artifacts/derived-identity.js";

/**
 * The logical identity of one structural handoff boundary.
 *
 * Derived rather than minted for the same reason the artifact rows are: the prepare write
 * happens before the in-memory transfer is proven, so an ambiguous outcome must be retriable
 * without creating a second durable record of a transfer that happened once.
 *
 * (organization, call, handoff number) fully determines it. The member names are deliberately
 * absent: a Squad member rename must never change the identity of a transfer already written.
 */
export function deriveHandoffBoundaryId(input: {
  orgId: string;
  callId: string;
  handoffNumber: number;
}): string {
  assertHandoffNumber(input.handoffNumber);
  return deriveArtifactId("chb", "acalys.handoff.boundary.v1", [
    input.orgId,
    input.callId,
    String(input.handoffNumber),
  ]);
}

/**
 * The logical identity of the context membership one handoff produced.
 *
 * Same tuple as the boundary, different domain string -- and that separation is load-bearing,
 * not cosmetic. The boundary and the snapshot are two rows in two tables describing the same
 * handoff; sharing a derivation domain would make them collide the moment either identity is
 * used to look the other up, or a single `text` primary key space is shared.
 */
export function deriveContextSnapshotId(input: {
  orgId: string;
  callId: string;
  handoffNumber: number;
}): string {
  assertHandoffNumber(input.handoffNumber);
  return deriveArtifactId("ccs", "acalys.context.snapshot.v1", [
    input.orgId,
    input.callId,
    String(input.handoffNumber),
  ]);
}

/**
 * Mirrors the `handoff_number BETWEEN 1 AND 1000` CHECK in `0044_call_artifact_context_history`.
 *
 * Both derivations call it, so an out-of-range number fails while it is still a bug in the
 * caller rather than a well-formed id that only the database rejects -- at which point the
 * failure looks like a storage fault instead of the counter corruption it actually is.
 */
export function assertHandoffNumber(handoffNumber: number): void {
  if (!Number.isInteger(handoffNumber) || handoffNumber < 1 || handoffNumber > 1_000) {
    throw new Error("A handoff number must be an integer between 1 and 1000.");
  }
}
