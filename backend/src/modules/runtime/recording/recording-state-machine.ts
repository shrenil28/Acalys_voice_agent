/**
 * The recording segment state machine, as a pure function.
 *
 * PostgreSQL enforces the same table in migration 0040 and is the real authority; this exists
 * so the coordinator can refuse an impossible transition BEFORE it opens a transaction, and
 * so the transition table can be read and tested without a database. The two must agree --
 * a contract test asserts they do, because a state machine that lives in two places and
 * disagrees with itself is worse than one that lives in neither.
 */
export type RecordingSegmentState =
  | "planned"
  | "starting"
  | "active"
  | "stopping"
  | "finalized"
  | "failed"
  | "abandoned"
  | "cancelled";

export type CallArtifactState = "pending" | "recording" | "finalizing" | "finalized" | "failed";

export const RECORDING_SEGMENT_TERMINAL_STATES = ["finalized", "failed", "abandoned", "cancelled"] as const;

/** Every state in which an external operation may or does exist, plus the pre-contact state. */
export const RECORDING_SEGMENT_OPEN_STATES = ["planned", "starting", "active", "stopping"] as const;

const SEGMENT_TRANSITIONS: Readonly<Record<RecordingSegmentState, readonly RecordingSegmentState[]>> = {
  planned: ["starting", "cancelled", "failed"],
  // Deliberately no path back to `planned`. Once the provider may have been contacted,
  // pretending it was not is exactly the mistake that produces a second physical recording.
  // `finalized` is reachable directly because a crash can hide the entire active window: the
  // reconciler may find an operation that both started and completed while nothing was durable.
  starting: ["active", "finalized", "failed", "abandoned"],
  active: ["stopping", "finalized", "failed"],
  stopping: ["finalized", "failed", "abandoned"],
  finalized: [],
  failed: [],
  abandoned: [],
  cancelled: [],
};

const ARTIFACT_TRANSITIONS: Readonly<Record<CallArtifactState, readonly CallArtifactState[]>> = {
  pending: ["recording", "finalizing", "finalized", "failed"],
  // `recording -> pending` is how a pause is represented: the segment stopped, recording is
  // still desired, and no segment is currently live.
  recording: ["pending", "finalizing", "failed"],
  finalizing: ["finalized", "failed"],
  finalized: [],
  failed: [],
};

export function isRecordingSegmentTerminal(state: RecordingSegmentState): boolean {
  return (RECORDING_SEGMENT_TERMINAL_STATES as readonly string[]).includes(state);
}

export function isRecordingSegmentOpen(state: RecordingSegmentState): boolean {
  return (RECORDING_SEGMENT_OPEN_STATES as readonly string[]).includes(state);
}

export function canTransitionSegment(from: RecordingSegmentState, to: RecordingSegmentState): boolean {
  if (from === to) return true;
  return (SEGMENT_TRANSITIONS[from] ?? []).includes(to);
}

export function canTransitionArtifact(from: CallArtifactState, to: CallArtifactState): boolean {
  if (from === to) return true;
  return (ARTIFACT_TRANSITIONS[from] ?? []).includes(to);
}

/**
 * States that assert an external operation exists must carry its identity, so that "active,
 * but we do not know what to stop" is unrepresentable rather than merely unlikely.
 */
export function requiresProviderOperationIdentity(state: RecordingSegmentState): boolean {
  return state === "active" || state === "stopping" || state === "finalized";
}

export function segmentTransitionTable(): Readonly<Record<RecordingSegmentState, readonly RecordingSegmentState[]>> {
  return SEGMENT_TRANSITIONS;
}

export function artifactTransitionTable(): Readonly<Record<CallArtifactState, readonly CallArtifactState[]>> {
  return ARTIFACT_TRANSITIONS;
}
