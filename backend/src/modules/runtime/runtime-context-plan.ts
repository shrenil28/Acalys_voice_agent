import type { RuntimeContextMessage } from "./runtime-adapters.js";

/**
 * What the next member of a Squad sees when control passes to it.
 *
 * The point of a Squad is that a handoff is not a new call: the caller must not have to repeat
 * themselves. The opposite failure is just as real -- carrying an entire transcript into every
 * member defeats the reason for having members at all, and costs tokens on every turn.
 */

export type HistoryMode = "full" | "none" | "last-n" | "summary" | "user-assistant" | "previous-assistant";

export type ContextPlan = {
  historyMode: HistoryMode;
  lastMessageCount?: number;
  includePreviousSystemPrompt: boolean;
  variableMode: "all" | "none" | "selected";
  selectedVariables?: readonly string[];
};

export type ContextProjection = {
  /**
   * Carried as identity envelopes, not bare wire messages.
   *
   * What the arriving member sees is also what a durable context snapshot has to be able to
   * name later. Re-deriving that identity downstream would mean matching on content, which
   * stops being reliable the moment two turns say the same thing.
   */
  messages: RuntimeContextMessage[];
  variables: Record<string, unknown>;
  /** Set when the plan asks for a summary the runtime must produce before the handoff lands. */
  summaryRequired: boolean;
  /**
   * The outgoing member's system prompt, when the plan asks to carry it.
   *
   * Returned separately rather than pushed into `messages` because a system prompt is not a
   * conversation turn: it is the instruction the next member runs under, and the caller
   * decides how to combine it with that member's own.
   */
  previousSystemPrompt?: string;
};

/** The spoken conversation only -- no tool calls and no tool results. */
function spokenOnly(messages: readonly RuntimeContextMessage[]): RuntimeContextMessage[] {
  return messages.filter(
    (entry) => (entry.message.role === "user" || entry.message.role === "assistant")
      && !entry.message.toolCalls?.length,
  );
}

/**
 * Projects the conversation for the member about to take over.
 *
 * `handoverIndex` is where the CURRENT member's turn began. `previous-assistant` needs it: that
 * mode exists for a member that handled something the next one must not see -- a card number,
 * a medical detail -- so its own turns are dropped while everything before them is kept.
 */
export function projectContext(
  plan: ContextPlan,
  messages: readonly RuntimeContextMessage[],
  variables: Record<string, unknown>,
  handoverIndex: number,
  previousSystemPrompt = "",
): ContextProjection {
  const carried = ((): RuntimeContextMessage[] => {
    switch (plan.historyMode) {
      case "none":
        return [];
      case "last-n": {
        // A plan that reached here without a count is a validation escape, not a licence to
        // carry everything: one message is the smallest honest reading of "last n".
        const count = plan.lastMessageCount ?? 1;
        return [...messages].slice(-count);
      }
      case "user-assistant":
        return spokenOnly(messages);
      case "previous-assistant":
        return messages.slice(0, Math.max(0, handoverIndex));
      case "summary":
        // The summary itself is produced by the runtime and prepended; nothing is replayed.
        return [];
      case "full":
      default:
        return [...messages];
    }
  })();

  return {
    // Copied so the arriving member cannot mutate the call's own history, and copied only one
    // level deep on purpose: the identity is the whole point of the envelope and must survive
    // the copy unchanged.
    messages: carried.map((entry) => ({
      logicalMessageId: entry.logicalMessageId,
      message: { ...entry.message },
    })),
    variables: projectVariables(plan, variables),
    summaryRequired: plan.historyMode === "summary",
    ...(plan.includePreviousSystemPrompt && previousSystemPrompt
      ? { previousSystemPrompt }
      : {}),
  };
}

/**
 * Which variables cross the handoff.
 *
 * `selected` is an allowlist rather than a denylist on purpose: a variable added later must
 * not start travelling to members that were never meant to see it.
 */
export function projectVariables(
  plan: ContextPlan,
  variables: Record<string, unknown>,
): Record<string, unknown> {
  if (plan.variableMode === "none") return {};
  if (plan.variableMode === "all") return { ...variables };

  const allowed = new Set(plan.selectedVariables ?? []);
  const projected: Record<string, unknown> = {};
  for (const name of allowed) {
    if (Object.prototype.hasOwnProperty.call(variables, name)) projected[name] = variables[name];
  }
  return projected;
}
