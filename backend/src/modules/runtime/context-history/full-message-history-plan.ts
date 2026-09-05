import type { AssistantVersionSnapshot } from "../../assistants/assistant-version.schemas.js";

/**
 * The message-history slice of the effective artifact plan.
 *
 * Sibling of `recording-plan.ts`, `transcript-plan.ts` and `logging-plan.ts`: same shape, same
 * derivation rule, same reason. Round 4D.2 deliberately keeps it that way -- an artifact policy
 * that resolved differently from its three siblings would be the surprising outcome, not the
 * consistent one. Squad-wide/member/destination override composition is explicitly Round 4C's
 * (Phase C) concern; this reads the admitted member's OWN frozen value only.
 */
export type EffectiveFullMessageHistoryPlan = {
  /**
   * `true` carries the complete cross-Assistant message history into the Call's artifact/
   * history read. `false` (the documented default) carries only the final active member's
   * actual context -- see `ArtifactHistorySelectorService.selectFinalContext`.
   */
  readonly fullMessageHistoryEnabled: boolean;
  readonly evidence: {
    readonly source: "admitted_assistant_version" | "upcast_default";
    readonly assistantVersionId: string | null;
  };
};

/**
 * Derive the plan from an ADMITTED version snapshot, never from current Assistant state, a
 * Squad's `membersOverrides`, a handoff destination's `squadOverrides`, or any other member's
 * value. A Call runs under the policy the FINAL ACTIVE MEMBER was admitted with; turning full
 * history on or off after the Call ends must not retroactively change what its artifact reads.
 */
export function deriveEffectiveFullMessageHistoryPlan(input: {
  /** Null for a transient member, which has no published version to name. */
  assistantVersionId: string | null;
  snapshot: AssistantVersionSnapshot;
}): EffectiveFullMessageHistoryPlan {
  const stored = input.snapshot.advanced.fullMessageHistoryEnabled;

  /**
   * Absent means a version published before Round 4D.2. Immutable snapshots are never
   * rewritten and their content hash covers exactly what was published, so the upcast happens
   * here rather than as a schema default -- the same reasoning as `transcriptPlan` and
   * `loggingEnabled`.
   *
   * Upcasts to `false`, UNLIKE its two siblings above: those Calls could not have run any
   * other way, since the field did not exist. `false` is also the documented per-Assistant
   * default, so this is the one case where "upcast default" and "documented default" agree.
   */
  if (stored === undefined) {
    return {
      fullMessageHistoryEnabled: false,
      evidence: { source: "upcast_default", assistantVersionId: input.assistantVersionId },
    };
  }
  return {
    // Fail closed on anything that is not literally true: a damaged or hand-edited row must
    // not be read as permission to carry cross-Assistant content into the artifact.
    fullMessageHistoryEnabled: stored === true,
    evidence: { source: "admitted_assistant_version", assistantVersionId: input.assistantVersionId },
  };
}
