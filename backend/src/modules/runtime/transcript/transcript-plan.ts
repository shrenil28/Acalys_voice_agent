import type { AssistantVersionSnapshot } from "../../assistants/assistant-version.schemas.js";

/**
 * The transcript slice of the effective artifact plan.
 *
 * Round 4B covers transcript capture only. The consolidated artifact plan -- logging, message
 * history modes, the rest -- lands in 4D. Modelling those here would mean inventing a durable
 * shape for policy the control plane cannot yet store.
 */
export type EffectiveTranscriptPlan = {
  /** Whether committed conversation content may be captured durably at all. */
  readonly enabled: boolean;
  /** Display label for this member's turns. Resolved at capture, never re-derived later. */
  readonly assistantName: string;
  readonly userName: string;
  readonly evidence: {
    readonly source: "admitted_assistant_version" | "upcast_default";
    readonly assistantVersionId: string;
  };
};

export const DEFAULT_ASSISTANT_SPEAKER_LABEL = "AI";
export const DEFAULT_USER_SPEAKER_LABEL = "User";

const MAX_SPEAKER_LABEL_LENGTH = 256;

/**
 * Derive the plan from an ADMITTED version snapshot, never from the Assistant's current
 * configuration.
 *
 * Same rule as Squad topology and recording, for the same reason: a Call runs under the policy
 * it was admitted with. Turning transcript capture on halfway through must not retroactively
 * capture what was already said in private, and turning it off must not erase what was already
 * captured with permission.
 *
 * The signature takes a snapshot rather than an Assistant id precisely so there is no way to
 * reach a live read from inside this function.
 */
export function deriveEffectiveTranscriptPlan(input: {
  assistantVersionId: string;
  snapshot: AssistantVersionSnapshot;
}): EffectiveTranscriptPlan {
  const stored = input.snapshot.advanced.transcriptPlan;

  /**
   * Absent means a snapshot published before this model existed.
   *
   * Immutable snapshots are never rewritten, and their content hash covers exactly the JSON
   * that was published -- so a Zod default that injected this key on read would change the
   * canonical form and fail the integrity check on every historical version. The upcast
   * therefore happens here, on the way out, exactly as `runtimeServer` does.
   *
   * It upcasts to ENABLED because that is what those Calls were actually running under: there
   * was no way to disable transcript capture when they were published.
   */
  if (!stored) {
    return {
      enabled: true,
      assistantName: DEFAULT_ASSISTANT_SPEAKER_LABEL,
      userName: DEFAULT_USER_SPEAKER_LABEL,
      evidence: { source: "upcast_default", assistantVersionId: input.assistantVersionId },
    };
  }

  return {
    enabled: stored.enabled === true,
    assistantName: speakerLabel(stored.assistantName, DEFAULT_ASSISTANT_SPEAKER_LABEL),
    userName: speakerLabel(stored.userName, DEFAULT_USER_SPEAKER_LABEL),
    evidence: { source: "admitted_assistant_version", assistantVersionId: input.assistantVersionId },
  };
}

/**
 * An empty configured name means "no opinion", not "an empty label", so it falls back rather
 * than producing a nameless speaker. Bounded because it is written to a durable column.
 */
function speakerLabel(configured: string | undefined, fallback: string): string {
  const trimmed = (configured ?? "").trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, MAX_SPEAKER_LABEL_LENGTH);
}

/**
 * The label a role is shown under, resolved at CAPTURE time.
 *
 * Stored alongside the row rather than rendered on read: a Squad may run "Concierge" and then
 * "Payments" in one Call, and renaming either afterwards must not retroactively relabel what
 * was already said.
 */
export function resolveSpeakerLabel(
  plan: EffectiveTranscriptPlan,
  role: "user" | "assistant" | "tool" | "system",
): string | null {
  switch (role) {
    case "user":
      return plan.userName;
    case "assistant":
      return plan.assistantName;
    default:
      // Tool and system messages have no speaker. Giving them one would put words in a
      // participant's mouth in every rendering built over these rows.
      return null;
  }
}
