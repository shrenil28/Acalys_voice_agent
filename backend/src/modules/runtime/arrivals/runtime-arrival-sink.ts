import type { RuntimeExecutionAuthority } from "../runtime-execution-fence.js";

/**
 * Where the session freezes what a handoff arrived at, before the transfer happens.
 *
 * A seam rather than the service itself, for the same reason `RuntimeRecordingSink` is one: a
 * `RuntimeSession` has to stay constructible without a database.
 *
 * The invariant the caller must preserve: no successful transfer may leave an active destination
 * without immutable arrival truth. So this is awaited BEFORE the in-memory swap, and a failure
 * cancels the transfer rather than proceeding without it.
 */
export type RuntimeArrivalSink = {
  freeze(input: {
    authority: RuntimeExecutionAuthority;
    orgId: string;
    callId: string;
    sourceHandoffGeneration: number;
    toolCallId: string;
    origin: "admitted" | "transient" | "dynamic";
    destinationKind: "assistant" | "squad";
    sourceMemberName: string | null;
    frozenInputs: Record<string, unknown>;
  }): Promise<{ id: string }>;
};
