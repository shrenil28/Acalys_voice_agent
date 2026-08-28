import { deriveArtifactId } from "../artifacts/derived-identity.js";

/**
 * The logical identity of one committed conversation message.
 *
 * Derived from (organization, call, execution attempt, commit ordinal) -- never from content.
 * "Okay." is a perfectly ordinary thing for a caller to say twice in one Call, and a
 * content-derived identity would silently collapse the second one into the first, losing a
 * real turn while looking like successful deduplication.
 *
 * The execution attempt is part of the tuple because a re-claimed execution restarts the
 * conversation with an empty history: its messages are genuinely new, not replays of the
 * previous attempt's. Including it keeps a retry of the SAME write idempotent while keeping a
 * second attempt's conversation distinct.
 */
export function deriveArtifactMessageId(input: {
  orgId: string;
  callId: string;
  executionAttempt: number;
  ordinal: number;
}): string {
  assertMessageOrdinal(input.ordinal);
  assertExecutionAttempt(input.executionAttempt);
  return deriveArtifactId("cmsg", "acalys.artifact.message.v1", [
    input.orgId,
    input.callId,
    String(input.executionAttempt),
    String(input.ordinal),
  ]);
}

export function assertMessageOrdinal(ordinal: number): void {
  if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > 1_000_000) {
    throw new Error("A committed message ordinal must be an integer between 1 and 1000000.");
  }
}

export function assertExecutionAttempt(attempt: number): void {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 1_000) {
    throw new Error("A runtime execution attempt must be an integer between 1 and 1000.");
  }
}
