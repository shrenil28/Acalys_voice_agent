import type { HandoffCondition } from "../squads/squad.schemas.js";
import { renderTemplate } from "./runtime-template.js";

/**
 * Deciding, on a live turn, whether a handoff should be refused or a line should be spoken.
 *
 * Everything here is decidable from the configuration and the transcript. That is the point:
 * "why was this handoff refused" has to be answerable months later, from stored data, without
 * rerunning a model and hoping it reads a sentence the same way twice.
 */

export type ConditionMessage = {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
};

export type ConditionContext = {
  messages: readonly ConditionMessage[];
  variables: Record<string, unknown>;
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

function messagesFor(condition: Extract<HandoffCondition, { kind: "regex" }>, messages: readonly ConditionMessage[]): ConditionMessage[] {
  const byRole = condition.role === "any" ? messages : messages.filter((message) => message.role === condition.role);
  if (byRole.length === 0) return [];
  if (condition.position === "first") return [byRole[0]!];
  if (condition.position === "last") return [byRole[byRole.length - 1]!];
  // Newest first: a condition about what was just said should not be decided by scanning a
  // long history before reaching it.
  return byRole.slice(-MAX_MESSAGES_TESTED);
}

function evaluateOne(condition: HandoffCondition, context: ConditionContext): boolean {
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
    // a basis for refusing a caller's handoff.
    return renderTemplate(condition.expression, context.variables).trim() === "true";
  }

  const results = condition.conditions.map((child) => evaluateCondition(child, context));
  return condition.operator === "or" ? results.some(Boolean) : results.every(Boolean);
}

/** Evaluates one condition, applying its own negation. */
export function evaluateCondition(condition: HandoffCondition, context: ConditionContext): boolean {
  const result = evaluateOne(condition, context);
  return condition.negate ? !result : result;
}

/**
 * Evaluates a list.
 *
 * An empty list is FALSE, not true. These lists gate an action -- refusing a handoff, speaking
 * a line -- and "no conditions" must not silently mean "always". Admission refuses an
 * on-condition plan with no conditions for the same reason.
 */
export function evaluateConditions(
  conditions: readonly HandoffCondition[],
  operator: "and" | "or",
  context: ConditionContext,
): boolean {
  if (conditions.length === 0) return false;
  const results = conditions.map((condition) => evaluateCondition(condition, context));
  return operator === "or" ? results.some(Boolean) : results.every(Boolean);
}
