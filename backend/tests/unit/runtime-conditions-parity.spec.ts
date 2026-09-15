import { describe, expect, it } from "vitest";
import { RejectionPlanSchema, RuntimeConditionSchema, type ConditionPosition, type RuntimeCondition } from "../../src/modules/conditions/condition.schemas.js";
import { evaluateCondition, type ConditionContext } from "../../src/modules/runtime/runtime-conditions.js";

/*
 * The shared runtime condition (owner decision, 15 September 2026): a regex may target a message by
 * index, and a template sees the transcript as `messages` and the time as `now`, alongside the call's
 * variables. Stored handoff plans, which use only the named positions, keep their meaning.
 */

const context = (overrides: Partial<ConditionContext> = {}): ConditionContext => ({
  messages: [
    { role: "user", content: "I want a refund" },
    { role: "assistant", content: "Can I have your order number?" },
    { role: "user", content: "It is 4471" },
    { role: "assistant", content: "Thanks, one moment." },
  ],
  variables: { tier: "gold", messages: "shadowed", now: "shadowed" },
  now: new Date("2026-09-15T10:30:00.000Z"),
  ...overrides,
});

const regex = (pattern: string, position: ConditionPosition, role: "any" | "user" | "assistant" = "any"): RuntimeCondition =>
  ({ kind: "regex", pattern, role, position, negate: false });
const template = (expression: string): RuntimeCondition => ({ kind: "template", expression, negate: false });

describe("regex conditions by message index", () => {
  it("counts from the start with 0 and from the end with -1", () => {
    expect(evaluateCondition(regex("refund", 0), context())).toBe(true);
    expect(evaluateCondition(regex("refund", 1), context())).toBe(false);
    expect(evaluateCondition(regex("one moment", -1), context())).toBe(true);
    expect(evaluateCondition(regex("4471", -2), context())).toBe(true);
    expect(evaluateCondition(regex("4471", -1), context())).toBe(false);
  });

  it("indexes within the role it targets", () => {
    expect(evaluateCondition(regex("4471", -1, "user"), context())).toBe(true);
    expect(evaluateCondition(regex("order number", 0, "assistant"), context())).toBe(true);
    expect(evaluateCondition(regex("refund", 1, "user"), context())).toBe(false);
  });

  it("is unmet when the index reaches past the transcript, rather than testing a neighbour", () => {
    expect(evaluateCondition(regex(".", 4), context())).toBe(false);
    expect(evaluateCondition(regex(".", -5), context())).toBe(false);
    expect(evaluateCondition(regex(".", 0), context({ messages: [] }))).toBe(false);
  });

  it("keeps the named positions a stored handoff plan uses", () => {
    expect(evaluateCondition(regex("refund", "first"), context())).toBe(true);
    expect(evaluateCondition(regex("one moment", "last"), context())).toBe(true);
    expect(evaluateCondition(regex("4471", "any"), context())).toBe(true);
  });

  it("accepts indexes only within the bound the evaluator tests", () => {
    const parse = (position: unknown) => RuntimeConditionSchema.safeParse({ kind: "regex", pattern: "x", position }).success;
    for (const position of [0, 199, -1, -200, "first", "last", "any"]) expect(parse(position), String(position)).toBe(true);
    for (const position of [200, -201, 1.5, "second"]) expect(parse(position), String(position)).toBe(false);
  });
});

describe("template conditions over messages and now", () => {
  it("sees the transcript as messages", () => {
    expect(evaluateCondition(template("{% if messages.size > 3 %}true{% endif %}"), context())).toBe(true);
    expect(evaluateCondition(template("{% assign last = messages | last %}{% if last.role == 'assistant' %}true{% endif %}"), context())).toBe(true);
    expect(evaluateCondition(template("{% if messages.size > 3 %}true{% endif %}"), context({ messages: [] }))).toBe(false);
  });

  it("sees the evaluation time as now", () => {
    expect(evaluateCondition(template("{% if now contains '2026-09-15' %}true{% endif %}"), context())).toBe(true);
    expect(evaluateCondition(template("{% if now contains '2026-09-16' %}true{% endif %}"), context())).toBe(false);
  });

  it("still sees the call's variables, and a variable cannot stand in for messages or now", () => {
    expect(evaluateCondition(template("{% if tier == 'gold' %}true{% endif %}"), context())).toBe(true);
    expect(evaluateCondition(template("{% if messages == 'shadowed' %}true{% endif %}"), context())).toBe(false);
    expect(evaluateCondition(template("{% if now == 'shadowed' %}true{% endif %}"), context())).toBe(false);
  });
});

describe("the shared rejection plan", () => {
  it("parses a stored handoff plan unchanged", () => {
    const stored = {
      mode: "on-condition",
      operator: "or",
      message: "I can't transfer you yet.",
      conditions: [{ kind: "regex", pattern: "manager", role: "user", position: "last", negate: false }],
    };
    expect(RejectionPlanSchema.parse(stored)).toEqual(stored);
  });

  it("refuses an on-condition plan with no conditions, and conditions on a never plan", () => {
    expect(RejectionPlanSchema.safeParse({ mode: "on-condition", conditions: [] }).success).toBe(false);
    expect(RejectionPlanSchema.safeParse({ mode: "never", conditions: [template("true")] }).success).toBe(false);
  });
});
