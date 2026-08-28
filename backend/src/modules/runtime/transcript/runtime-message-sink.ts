import type { RuntimeToolCall } from "../runtime-adapters.js";
import type { EffectiveTranscriptPlan } from "./transcript-plan.js";

/**
 * One conversational message, at the moment the runtime commits it.
 *
 * This is THE boundary between runtime state and durable artifacts. It exists so the artifact
 * producer consumes the same event the session's own history does, rather than being wired
 * independently into the model or transcriber adapters -- two independent taps on the same
 * conversation drift, and then the durable transcript disagrees with what the model was
 * actually shown.
 *
 * The artifact is emphatically NOT derived by dumping session history at the end of a Call.
 * Two reasons, and either alone is sufficient: history is replaced wholesale at every handoff,
 * so it is not a record of the conversation; and it deliberately contains content that policy
 * forbids retaining.
 */
export type CommittedRuntimeMessage = {
  /**
   * Position in this execution attempt's commit order.
   *
   * Every committed message takes the next ordinal whether or not policy permits capturing it.
   * That is what keeps a captured message's logical identity stable regardless of what was
   * said -- and not retained -- before it.
   */
  readonly ordinal: number;
  /**
   * The artifact-facing role.
   *
   * Not always the role the message carries in runtime history: a handoff completion hint is
   * fed to the model as a user turn so the destination member acts on it, but nobody said it,
   * so it is captured as `system` rather than put in the caller's mouth.
   */
  readonly role: "user" | "assistant" | "tool" | "system";
  readonly content: string;
  readonly toolCalls?: readonly RuntimeToolCall[];
  readonly toolCallId?: string;
  readonly isError?: boolean;
  /** The Squad member that was active. Null for a plain Assistant Call. */
  readonly memberName: string | null;
  /** The published version that produced it. Null for a transient, never-published member. */
  readonly assistantVersionId: string | null;
  /** The effective plan AT COMMIT TIME. A later handoff cannot retroactively change it. */
  readonly plan: EffectiveTranscriptPlan;
  /**
   * The Squad member segment active at commit time.
   *
   * Read here rather than derived later for the same reason `plan` is: a handoff that happens
   * afterwards must not retroactively reassign what was already said to the member that
   * followed. Nothing downstream can recover it from row order either -- a context plan that
   * filters by role instead of slicing a prefix leaves a segment that is not contiguous in
   * sequence at all, so there is no cutoff to compare against.
   */
  readonly handoffGeneration: number;
  /** Milliseconds from session start on a monotonic clock, never a wall clock. */
  readonly msFromStart: number;
};

/**
 * Where committed messages go.
 *
 * An interface so the session stays testable without a database, and so the durable producer
 * can be absent entirely -- a session with no sink is a fully working session that simply
 * retains nothing.
 */
export interface RuntimeMessageSink {
  /**
   * Must not throw.
   *
   * A conversation in progress is worth more than its transcript. A capture failure is
   * recorded as a degraded artifact, never surfaced as a turn failure that would drop a live
   * caller, so implementations absorb their own errors.
   */
  capture(message: CommittedRuntimeMessage): Promise<void>;
}
