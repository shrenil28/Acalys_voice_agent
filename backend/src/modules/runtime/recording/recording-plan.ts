import type { AssistantVersionSnapshot } from "../../assistants/assistant-version.schemas.js";

/**
 * The recording slice of the effective artifact plan.
 *
 * Round 4A.1 covers audio recording only. The wider artifact plan -- transcript, logging,
 * message history -- is deliberately not modelled here: the frontend exposes those controls
 * but nothing persists them yet, and inventing a durable shape for a policy the control plane
 * cannot actually store would be a schema built ahead of its execution.
 */
export type EffectiveRecordingPlan = {
  /** The DESIRED side of the desired/observed/durable invariant. */
  readonly recordingEnabled: boolean;
  readonly format: RecordingFormat;
  /** Frozen evidence of what this was derived from, stored verbatim for explainability. */
  readonly evidence: {
    readonly source: "admitted_assistant_version";
    /**
     * Null for a transient member, whose configuration was never published and so has no version
     * identity. The absence is recorded rather than papered over: a plan derived from an inline
     * definition has different provenance from one derived from a published version, and a
     * placeholder id would claim a version that does not exist.
     */
    readonly assistantVersionId: string | null;
    readonly recordingEnabled: boolean;
    readonly privacyMode: boolean;
  };
};

/**
 * Audio-only for now, matching what the runtime actually captures. `videoRecording` exists in
 * the editor as unbacked local state; it is not read here, because a plan may only promise
 * what the runtime can deliver.
 */
export type RecordingFormat = "ogg";

export const DEFAULT_RECORDING_FORMAT: RecordingFormat = "ogg";

/**
 * Derive the plan from the ADMITTED version snapshot -- the one frozen into the Call at
 * admission -- and never from the Assistant's current configuration.
 *
 * This is the same rule Round 3 established for Squad topology, for the same reason: a Call
 * ran under the policy it was admitted with. An operator turning recording on halfway through
 * a conversation must not retroactively make it true that the Call was being recorded, and
 * turning it off must not erase the segments already produced.
 *
 * The caller is responsible for passing a snapshot that came from the durable resolution. The
 * signature takes a snapshot rather than an Assistant id precisely so that there is no way to
 * reach a live read from inside this function.
 */
export function deriveEffectiveRecordingPlan(input: {
  assistantVersionId: string | null;
  snapshot: AssistantVersionSnapshot;
}): EffectiveRecordingPlan {
  const advanced = input.snapshot.advanced;
  const recordingEnabled = advanced.recordingEnabled === true;
  return {
    recordingEnabled,
    format: DEFAULT_RECORDING_FORMAT,
    evidence: {
      source: "admitted_assistant_version",
      assistantVersionId: input.assistantVersionId,
      recordingEnabled,
      // Captured as evidence, not applied. `privacyMode` has no defined recording semantic in
      // the control plane today, and giving it one here would be inventing product behaviour
      // in the runtime rather than modelling what the Assistant was actually configured with.
      privacyMode: advanced.privacyMode === true,
    },
  };
}
