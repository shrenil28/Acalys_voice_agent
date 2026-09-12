import type { StructuredOutputCondition } from "./structured-output.schemas.js";

/**
 * Whether a structured output should run for a given call.
 *
 * ## Skipped is not failed
 *
 * This is the distinction the whole module exists to preserve. A condition that does not pass
 * means the customer asked for this output NOT to run on this call -- a two-turn wrong number
 * is not worth extracting an appointment from. That is a correct outcome, it costs nothing,
 * and reporting it as a failure would make a dashboard full of red for a system working
 * exactly as configured.
 *
 * ## AND, and short-circuit
 *
 * Every condition must pass. Evaluation stops at the first that does not, and THAT condition
 * is what gets reported -- which matches the reference platform's `unmetCondition` being a
 * single value rather than a list, and is also the only answer that is stable: reporting "all
 * the conditions that failed" would change as soon as an unrelated one was edited.
 */

/** The call facts a gate is decided from. Deliberately tiny: no transcript, no content. */
export type ConditionFacts = {
  /** Conversation messages the call actually produced. */
  readonly messageCount: number;
  /**
   * Call duration in seconds, or null when the call carries no usable timestamps.
   *
   * Null is NOT zero. The reference platform documents that a duration check passes when
   * timestamps are unavailable, because the alternative silently skips every extraction on a
   * surface that has no clock -- and "we could not measure it" is not evidence of a short call.
   */
  readonly durationSeconds: number | null;
  /** The call's ended reason, or null if it ended without one being recorded. */
  readonly endedReason: string | null;
};

/**
 * The runtime default minimum message count.
 *
 * The reference platform documents that a runtime default exists and that `minMessages.count:
 * 0` removes it, but publishes no value for it -- so this number is Acalys' own, chosen rather
 * than guessed at, and recorded as discrepancy D5 in the ledger.
 *
 * One message: a conversation with nothing in it has nothing to extract, and running a model
 * over an empty transcript costs money to produce a null. Anything higher would be inventing
 * a product opinion about what "too short" means, which belongs to the customer and is exactly
 * what the `minMessages` condition is for.
 */
export const RUNTIME_DEFAULT_MIN_MESSAGES = 1;

export type ConditionOutcome =
  | { readonly run: true }
  | { readonly run: false; readonly unmetCondition: StructuredOutputCondition };

export function evaluateConditions(
  conditions: readonly StructuredOutputCondition[],
  facts: ConditionFacts,
): ConditionOutcome {
  /**
   * The runtime default applies only when the customer has said nothing about message count.
   *
   * An explicit `minMessages` -- including `0` -- replaces it entirely, which is what makes
   * `count: 0` a meaningful instruction rather than a no-op.
   */
  const hasExplicitMinMessages = conditions.some((condition) => condition.type === "minMessages");
  const effective: StructuredOutputCondition[] = hasExplicitMinMessages
    ? [...conditions]
    : [{ type: "minMessages", count: RUNTIME_DEFAULT_MIN_MESSAGES }, ...conditions];

  for (const condition of effective) {
    if (!passes(condition, facts)) return { run: false, unmetCondition: condition };
  }
  return { run: true };
}

function passes(condition: StructuredOutputCondition, facts: ConditionFacts): boolean {
  switch (condition.type) {
    case "minMessages":
      return facts.messageCount >= condition.count;
    case "minCallDuration":
      // Unmeasurable passes; see ConditionFacts.durationSeconds.
      return facts.durationSeconds === null || facts.durationSeconds >= condition.seconds;
    case "endedReason": {
      /**
       * A call with no recorded ended reason is not a member of any set.
       *
       * `oneOf` therefore fails (it is not one of them) and `notOneOf` passes (it is not one
       * of them either). Both readings follow from the same fact, which is why they are
       * written as one expression rather than as two special cases that could drift apart.
       */
      const isMember = facts.endedReason !== null && condition.values.includes(facts.endedReason);
      return condition.operator === "oneOf" ? isMember : !isMember;
    }
    default: {
      const exhaustive: never = condition;
      throw new Error(`Unhandled structured output condition ${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * A skip reason that is safe to persist, log and return.
 *
 * It carries the CONDITION -- the customer's own configuration -- and never a call fact: how
 * many messages the call had and why it ended are facts about a conversation, and the skip
 * record is read in places (metrics, logs, webhook payloads) where conversation facts do not
 * belong. The reference platform's `SkippedStructuredOutput` has exactly this shape.
 */
export type SkippedStructuredOutput = {
  readonly name: string;
  readonly unmetCondition: StructuredOutputCondition;
};

export function describeSkip(name: string, unmetCondition: StructuredOutputCondition): SkippedStructuredOutput {
  return { name, unmetCondition };
}

/** A one-line, human-readable explanation for a call log. Contains no conversation content. */
export function skipSummary(unmetCondition: StructuredOutputCondition): string {
  switch (unmetCondition.type) {
    case "minMessages":
      return unmetCondition.count === RUNTIME_DEFAULT_MIN_MESSAGES
        ? "Skipped — the conversation had no messages to extract from"
        : `Skipped — minimum ${unmetCondition.count} messages not met`;
    case "minCallDuration":
      return `Skipped — minimum ${unmetCondition.seconds}s call duration not met`;
    case "endedReason":
      return unmetCondition.operator === "oneOf"
        ? "Skipped — the call did not end for one of the required reasons"
        : "Skipped — the call ended for an excluded reason";
    default: {
      const exhaustive: never = unmetCondition;
      throw new Error(`Unhandled structured output condition ${JSON.stringify(exhaustive)}`);
    }
  }
}
