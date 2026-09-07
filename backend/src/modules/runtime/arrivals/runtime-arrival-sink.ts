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
  /**
   * The arrival already frozen for this invocation, if there is one.
   *
   * Consulted BEFORE a destination is resolved, and only for destinations that reach outside the
   * Call. Everything else resolves from frozen state anyway, so re-resolving it is free; a
   * routing server is not, and asking it twice about one logical handoff lets an external answer
   * change a transfer the Call has already committed to.
   */
  findFrozen(input: {
    orgId: string;
    callId: string;
    sourceHandoffGeneration: number;
    toolCallId: string;
  }): Promise<{
    id: string;
    resolvedMemberName: string | null;
    resolvedSquadNodeKey: string | null;
    squadOverrides: Record<string, unknown>;
    assistantOverrides: Record<string, unknown>;
  } | null>;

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
