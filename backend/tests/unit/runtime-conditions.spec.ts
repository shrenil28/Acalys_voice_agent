import { describe, expect, it } from "vitest";
import type { HandoffCondition } from "../../src/modules/squads/squad.schemas.js";
import {
  evaluateCondition,
  evaluateConditions,
  type ConditionContext,
} from "../../src/modules/runtime/runtime-conditions.js";

/**
 * Whether a handoff is refused has to be decidable from the configuration and the transcript.
 * These are the cases where "roughly right" would be wrong: a caller who should have been
 * transferred and was not, or one who should have been kept and was handed on.
 */

const context = (overrides: Partial<ConditionContext> = {}): ConditionContext => ({
  messages: [
    { role: "system", content: "You are a billing assistant." },
    { role: "user", content: "I need my account number" },
    { role: "assistant", content: "Let me check that for you" },
    { role: "user", content: "thanks" },
  ],
  variables: { authenticated: "true", tier: "gold", attempts: 2 },
  ...overrides,
});

const regex = (over: Partial<Extract<HandoffCondition, { kind: "regex" }>> = {}): HandoffCondition => ({
  kind: "regex", pattern: "account number", role: "any", position: "any", negate: false, ...over,
});

const template = (expression: string, negate = false): HandoffCondition =>
  ({ kind: "template", expression, negate });

describe("regex conditions", () => {
  it("matches anywhere in the transcript by default", () => {
    expect(evaluateCondition(regex(), context())).toBe(true);
    expect(evaluateCondition(regex({ pattern: "refund" }), context())).toBe(false);
  });

  it("matches case-insensitively", () => {
    expect(evaluateCondition(regex({ pattern: "ACCOUNT NUMBER" }), context())).toBe(true);
  });

  it("restricts to a role", () => {
    expect(evaluateCondition(regex({ role: "user" }), context())).toBe(true);
    // The assistant never said it, so a condition about what the assistant said is false.
    expect(evaluateCondition(regex({ role: "assistant" }), context())).toBe(false);
  });

  it("restricts to the first or most recent message of that role", () => {
    expect(evaluateCondition(regex({ role: "user", position: "first" }), context())).toBe(true);
    // The caller's LAST message was "thanks".
    expect(evaluateCondition(regex({ role: "user", position: "last" }), context())).toBe(false);
    expect(evaluateCondition(regex({ pattern: "thanks", role: "user", position: "last" }), context())).toBe(true);
  });

  it("negates", () => {
    expect(evaluateCondition(regex({ negate: true }), context())).toBe(false);
    expect(evaluateCondition(regex({ pattern: "refund", negate: true }), context())).toBe(true);
  });

  it("treats an uncompilable stored pattern as unmet rather than throwing", () => {
    // Admission compiles every pattern, so reaching this means stored data changed underneath
    // us. Throwing here would drop a live call over a configuration problem.
    expect(evaluateCondition(regex({ pattern: "(unclosed" }), context())).toBe(false);
  });

  it("is false against an empty transcript", () => {
    expect(evaluateCondition(regex(), context({ messages: [] }))).toBe(false);
    expect(evaluateCondition(regex({ position: "last" }), context({ messages: [] }))).toBe(false);
  });
});

describe("template conditions", () => {
  it("is true only for exactly true", () => {
    expect(evaluateCondition(template("{{authenticated}}"), context())).toBe(true);
    expect(evaluateCondition(template("{{tier}}"), context())).toBe(false);
  });

  /**
   * A condition that is only probably true is not a basis for refusing a caller's handoff, so
   * everything short of exactly "true" is false -- including a missing variable, which renders
   * to nothing.
   */
  it("is false for near-misses and missing variables", () => {
    for (const expression of ["{{missing}}", "{{attempts}}", "TRUE", "1", "yes", ""]) {
      expect(evaluateCondition(template(expression || "{{blank}}"), context()), expression).toBe(false);
    }
  });

  it("negates", () => {
    expect(evaluateCondition(template("{{authenticated}}", true), context())).toBe(false);
    expect(evaluateCondition(template("{{missing}}", true), context())).toBe(true);
  });
});

describe("group conditions", () => {
  const group = (operator: "and" | "or", conditions: HandoffCondition[], negate = false): HandoffCondition =>
    ({ kind: "group", operator, conditions, negate });

  it("combines with and", () => {
    expect(evaluateCondition(group("and", [regex(), template("{{authenticated}}")]), context())).toBe(true);
    expect(evaluateCondition(group("and", [regex({ pattern: "refund" }), template("{{authenticated}}")]), context())).toBe(false);
  });

  it("combines with or", () => {
    expect(evaluateCondition(group("or", [regex({ pattern: "refund" }), template("{{authenticated}}")]), context())).toBe(true);
    expect(evaluateCondition(group("or", [regex({ pattern: "refund" }), template("{{missing}}")]), context())).toBe(false);
  });

  it("nests, and negates the whole group", () => {
    const nested = group("or", [group("and", [regex(), template("{{authenticated}}")])]);
    expect(evaluateCondition(nested, context())).toBe(true);
    expect(evaluateCondition(group("or", [nested], true), context())).toBe(false);
  });
});

describe("evaluateConditions", () => {
  it("applies the operator across the list", () => {
    expect(evaluateConditions([regex(), template("{{authenticated}}")], "and", context())).toBe(true);
    expect(evaluateConditions([regex({ pattern: "refund" }), template("{{authenticated}}")], "and", context())).toBe(false);
    expect(evaluateConditions([regex({ pattern: "refund" }), template("{{authenticated}}")], "or", context())).toBe(true);
  });

  /**
   * These lists gate an action. "No conditions" must never silently mean "always" -- that
   * would turn an unfinished rejection plan into one that refuses every handoff.
   */
  it("treats an empty list as false, not as always", () => {
    expect(evaluateConditions([], "and", context())).toBe(false);
    expect(evaluateConditions([], "or", context())).toBe(false);
  });
});
