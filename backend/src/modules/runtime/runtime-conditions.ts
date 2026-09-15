import type { RuntimeCondition } from "../conditions/condition.schemas.js";
import { renderTemplate } from "./runtime-template.js";

/**
 * Deciding, on a live turn, whether a handoff or a Tool call should be refused or a line should be
 * spoken.
 *
 * Everything here is decidable from the configuration and the transcript. That is the point:
 * "why was this refused" has to be answerable months later, from stored data, without rerunning a
 * model and hoping it reads a sentence the same way twice.
 */

export type ConditionMessage = {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
};

export type ConditionContext = {
  messages: readonly ConditionMessage[];
  variables: Record<string, unknown>;
  /** The evaluation time a template sees as `now`. Absent means the current time; tests pin it. */
  now?: Date;
};

/**
 * How much transcript one regex is tested against.
 *
 * JavaScript has no regex timeout, so a pattern that backtracks badly is bounded by limiting
 * what it runs on rather than how long it runs. Patterns are already length-capped at
 * admission; this caps the other side.
 */
const MAX_MESSAGES_TESTED = 200;
const MAX_CONTENT_TESTED = 8_000;

function messagesFor(condition: Extract<RuntimeCondition, { kind: "regex" }>, messages: readonly ConditionMessage[]): ConditionMessage[] {
  const byRole = condition.role === "any" ? messages : messages.filter((message) => message.role === condition.role);
  if (byRole.length === 0) return [];
  if (condition.position === "first") return [byRole[0]!];
  if (condition.position === "last") return [byRole[byRole.length - 1]!];
  if (typeof condition.position === "number") {
    // 0 is the first message of that role and -1 the most recent. A position the transcript does not
    // reach names no message, so the condition is unmet rather than tested against a neighbour.
    const index = condition.position >= 0 ? condition.position : byRole.length + condition.position;
    const message = byRole[index];
    return message ? [message] : [];
  }
  // Newest first: a condition about what was just said should not be decided by scanning a
  // long history before reaching it.
  return byRole.slice(-MAX_MESSAGES_TESTED);
}

/**
 * What a template condition renders against: the call's variables, plus `messages` (the bounded
 * transcript) and `now` (an ISO timestamp). The two runtime names win over a variable of the same name,
 * so a condition about the transcript cannot be answered by a variable that merely shares its name.
 */
function templateScope(context: ConditionContext): Record<string, unknown> {
  return {
    ...context.variables,
    messages: context.messages
      .slice(-MAX_MESSAGES_TESTED)
      .map((message) => ({ role: message.role, content: message.content.slice(0, MAX_CONTENT_TESTED) })),
    now: (context.now ?? new Date()).toISOString(),
  };
}

function evaluateOne(condition: RuntimeCondition, context: ConditionContext): boolean {
  if (condition.kind === "regex") {
    let pattern: RegExp;
    try {
      pattern = new RegExp(condition.pattern, "iu");
    } catch {
      // Admission compiles every pattern, so reaching here means the stored value changed
      // underneath us. A condition that cannot be evaluated has not been met.
      return false;
    }
    return messagesFor(condition, context.messages)
      .some((message) => pattern.test(message.content.slice(0, MAX_CONTENT_TESTED)));
  }

  if (condition.kind === "template") {
    // Exactly "true" counts. Anything else -- "TRUE", "1", an empty render because the
    // variable is missing -- is false, because a condition that is only probably true is not
    // a basis for refusing a caller.
    return renderTemplate(condition.expression, templateScope(context)).trim() === "true";
  }

  const results = condition.conditions.map((child) => evaluateCondition(child, context));
  return condition.operator === "or" ? results.some(Boolean) : results.every(Boolean);
}

/** Evaluates one condition, applying its own negation. */
export function evaluateCondition(condition: RuntimeCondition, context: ConditionContext): boolean {
  const result = evaluateOne(condition, context);
  return condition.negate ? !result : result;
}

/**
 * Evaluates a list.
 *
 * An empty list is FALSE, not true. These lists gate an action -- refusing a handoff or a Tool call,
 * speaking a line -- and "no conditions" must not silently mean "always". Admission refuses an
 * on-condition plan with no conditions for the same reason.
 */
export function evaluateConditions(
  conditions: readonly RuntimeCondition[],
  operator: "and" | "or",
  context: ConditionContext,
): boolean {
  if (conditions.length === 0) return false;
  const results = conditions.map((condition) => evaluateCondition(condition, context));
  return operator === "or" ? results.some(Boolean) : results.every(Boolean);
}
