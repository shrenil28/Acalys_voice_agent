import { createHash } from "node:crypto";

/**
 * Crockford base32, lowercase -- the same alphabet the ULID ids elsewhere in Acalys use, so a
 * derived identity is indistinguishable in shape from a minted one and passes the same
 * `^[0-9a-hjkmnp-tv-z]{26}$` validation.
 */
const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
const ID_LENGTH = 26;

/**
 * Deterministic identity, derived rather than minted.
 *
 * A recording segment must be identifiable BEFORE the provider is contacted, and must remain
 * identifiable by a process that crashed and restarted with nothing but the Call in hand. A
 * random id cannot do that: the restarted worker would mint a second one, fail to recognise
 * the external operation it had already created, and start a duplicate recording.
 *
 * Domain separation and the explicit field order are load-bearing. Concatenating identifiers
 * without a separator would let two different tuples derive the same identity.
 */
function deriveId(prefix: string, domain: string, parts: readonly string[]): string {
  for (const part of parts) {
    if (typeof part !== "string" || part.length === 0 || part.length > 256 || part.includes(" ")) {
      throw new Error("Recording identity components must be non-empty strings under 256 characters.");
    }
  }
  const digest = createHash("sha256").update(`${domain} ${parts.join(" ")}`, "utf8").digest();
  let id = "";
  // 26 characters at 5 bits each, read one byte per character from a 256-bit digest. Taking
  // the low 5 bits of independent bytes keeps every character uniformly distributed.
  for (let index = 0; index < ID_LENGTH; index += 1) {
    id += CROCKFORD[digest[index]! % 32];
  }
  return `${prefix}_${id}`;
}

/** Exactly one recording artifact per Call, so (org, call, kind) fully determines it. */
export function deriveCallArtifactId(input: { orgId: string; callId: string; kind: "recording" }): string {
  return deriveId("cart", "acalys.artifact.v1", [input.orgId, input.callId, input.kind]);
}

export function deriveRecordingSegmentId(input: {
  orgId: string;
  callId: string;
  artifactId: string;
  sequence: number;
}): string {
  assertRecordingSequence(input.sequence);
  return deriveId("crseg", "acalys.recording.segment.v1", [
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
