import { deriveArtifactId } from "../artifacts/derived-identity.js";

/** Exactly one artifact of a kind per Call, so (org, call, kind) fully determines it. */
export function deriveCallArtifactId(input: { orgId: string; callId: string; kind: "recording" | "transcript" | "log" }): string {
  return deriveArtifactId("cart", "acalys.artifact.v1", [input.orgId, input.callId, input.kind]);
}

export function deriveRecordingSegmentId(input: {
  orgId: string;
  callId: string;
  artifactId: string;
  sequence: number;
}): string {
  assertRecordingSequence(input.sequence);
  return deriveArtifactId("crseg", "acalys.recording.segment.v1", [
    input.orgId,
    input.callId,
    input.artifactId,
    String(input.sequence),
  ]);
}

/**
 * The logical operation key handed to the provider and embedded in the storage object key.
 *
 * Derived from the segment id rather than from the raw tuple, so segment identity is defined
 * in exactly one place. Mutable names -- Assistant name, Squad name, member name -- are
 * deliberately absent: a rename must never change the key reconciliation matches on, or a
 * recording already in flight would become unrecognisable to the process that owns it.
 */
export function deriveRecordingOperationKey(segmentId: string): string {
  if (!/^crseg_[0-9a-hjkmnp-tv-z]{26}$/.test(segmentId)) {
    throw new Error("A recording operation key requires a derived segment identity.");
  }
  return `acalys-rec-${segmentId.slice("crseg_".length)}`;
}

export function assertRecordingSequence(sequence: number): void {
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > 10_000) {
    throw new Error("A recording segment sequence must be an integer between 1 and 10000.");
  }
}

/**
 * Recover the segment identity an operation key names.
 *
 * The two are the same 26 characters behind different prefixes, so this is a pure rename and
 * not a lookup -- which matters, because a reconciler must be able to match a provider's
 * recording back to a segment without first having found the row.
 */
export function segmentIdFromOperationKey(operationKey: string): string {
  const match = /^acalys-rec-([0-9a-hjkmnp-tv-z]{26})$/.exec(operationKey);
  if (!match) throw new Error("Not an Acalys recording operation key.");
  return `crseg_${match[1]!}`;
}
