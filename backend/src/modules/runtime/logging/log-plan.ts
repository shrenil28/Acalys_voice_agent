import type { AssistantVersionSnapshot } from "../../assistants/assistant-version.schemas.js";

/**
 * The logging slice of the effective artifact plan.
 *
 * Independent of transcript and of recording, deliberately. The three are separately
 * configurable artifact producers, and an Assistant that keeps its words private may still
 * want its timing and failures visible -- or the reverse.
 */
export type EffectiveLoggingPlan = {
  /** Whether CUSTOMER artifact log events may be produced. Never gates platform telemetry. */
  readonly enabled: boolean;
  readonly evidence: {
    readonly source: "admitted_assistant_version" | "upcast_default";
    readonly assistantVersionId: string;
  };
};

/**
 * Derive the plan from an ADMITTED version snapshot, never from current Assistant state.
 *
 * Same rule as Squad topology, recording and transcript: a Call runs under the policy it was
 * admitted with. Turning logging on halfway through must not retroactively produce a timeline
 * for a segment that was configured to leave none.
 */
export function deriveEffectiveLoggingPlan(input: {
  assistantVersionId: string;
  snapshot: AssistantVersionSnapshot;
}): EffectiveLoggingPlan {
  const stored = input.snapshot.advanced.loggingEnabled;

  /**
   * Absent means a snapshot published before this control existed. Immutable snapshots are
   * never rewritten and their content hash covers exactly what was published, so the upcast
   * happens here rather than as a schema default -- the same reasoning as `transcriptPlan`.
   *
   * It upcasts to ENABLED because that is what those Calls were running under: there was no
   * way to disable logging when they were published.
   */
  if (stored === undefined) {
    return { enabled: true, evidence: { source: "upcast_default", assistantVersionId: input.assistantVersionId } };
  }
  return {
    // Fail closed on anything that is not literally true: a damaged or hand-edited row must
    // not be read as permission to produce a customer artifact.
    enabled: stored === true,
    evidence: { source: "admitted_assistant_version", assistantVersionId: input.assistantVersionId },
  };
}
