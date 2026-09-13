import { describe, expect, it } from "vitest";
import {
  RUNTIME_DEFAULT_MIN_MESSAGES,
  evaluateConditions,
  skipSummary,
  type ConditionFacts,
} from "../../src/modules/structured-outputs/structured-output-conditions.js";
import type { StructuredOutputCondition } from "../../src/modules/structured-outputs/structured-output.schemas.js";

/**
 * Conditions decide whether an extraction runs at all.
 *
 * The distinction being protected throughout: a condition that does not pass means SKIPPED,
 * which is the customer's configuration working, not a failure. Everything else follows from
 * AND semantics and from the exact meaning of each condition's edge cases.
 */

const CALL: ConditionFacts = { messageCount: 12, durationSeconds: 90, endedReason: "customer-ended-call" };

const facts = (overrides: Partial<ConditionFacts> = {}): ConditionFacts => ({ ...CALL, ...overrides });

describe("the runtime default minimum", () => {
  it("skips a conversation with no messages when nothing is configured", () => {
    const outcome = evaluateConditions([], facts({ messageCount: 0 }));
    expect(outcome.run).toBe(false);
    expect(outcome.run === false && outcome.unmetCondition)
      .toEqual({ type: "minMessages", count: RUNTIME_DEFAULT_MIN_MESSAGES });
  });

  it("runs an ordinary conversation when nothing is configured", () => {
    expect(evaluateConditions([], facts()).run).toBe(true);
  });

  it("is removed by an explicit count of 0, which is the documented way to say 'always run'", () => {
    const outcome = evaluateConditions([{ type: "minMessages", count: 0 }], facts({ messageCount: 0 }));
    expect(outcome.run).toBe(true);
  });

  it("is replaced, not added to, by an explicit count", () => {
    // If the default were also applied, a call with 3 messages would still pass both; the
    // point is that the customer's number is the only one in effect.
    const outcome = evaluateConditions([{ type: "minMessages", count: 5 }], facts({ messageCount: 3 }));
    expect(outcome.run === false && outcome.unmetCondition).toEqual({ type: "minMessages", count: 5 });
  });
});

describe("AND semantics", () => {
  const conditions: StructuredOutputCondition[] = [
    { type: "minMessages", count: 4 },
    { type: "minCallDuration", seconds: 30 },
    { type: "endedReason", operator: "notOneOf", values: ["customer-did-not-answer"] },
  ];

  it("runs only when every condition passes", () => {
    expect(evaluateConditions(conditions, facts()).run).toBe(true);
  });

  it("reports the FIRST unmet condition and stops there", () => {
    const outcome = evaluateConditions(conditions, facts({ messageCount: 2, durationSeconds: 1 }));
    // Both the message and duration conditions fail; the first one is the answer, so the
    // reported reason does not change when an unrelated later condition is edited.
    expect(outcome.run === false && outcome.unmetCondition).toEqual({ type: "minMessages", count: 4 });
  });
});

describe("minCallDuration", () => {
  it("passes at exactly the threshold", () => {
    expect(evaluateConditions([{ type: "minCallDuration", seconds: 30 }], facts({ durationSeconds: 30 })).run).toBe(true);
  });

  it("passes when the call carries no usable timestamps, rather than skipping every extraction", () => {
    const outcome = evaluateConditions([{ type: "minCallDuration", seconds: 30 }], facts({ durationSeconds: null }));
    expect(outcome.run).toBe(true);
  });

  it("skips a call that is genuinely too short", () => {
    expect(evaluateConditions([{ type: "minCallDuration", seconds: 30 }], facts({ durationSeconds: 29 })).run).toBe(false);
  });
});

describe("endedReason", () => {
  const oneOf: StructuredOutputCondition = { type: "endedReason", operator: "oneOf", values: ["customer-ended-call"] };
  const notOneOf: StructuredOutputCondition = { type: "endedReason", operator: "notOneOf", values: ["customer-ended-call"] };

  it("runs on membership for oneOf and on absence for notOneOf", () => {
    expect(evaluateConditions([oneOf], facts()).run).toBe(true);
    expect(evaluateConditions([notOneOf], facts()).run).toBe(false);
  });

  it("treats an unrecorded ended reason as membership of nothing", () => {
    expect(evaluateConditions([oneOf], facts({ endedReason: null })).run).toBe(false);
    expect(evaluateConditions([notOneOf], facts({ endedReason: null })).run).toBe(true);
  });

  it("matches exactly, never by prefix", () => {
    const condition: StructuredOutputCondition = {
      type: "endedReason", operator: "oneOf", values: ["customer-ended"],
    };
    expect(evaluateConditions([condition], facts({ endedReason: "customer-ended-call" })).run).toBe(false);
  });
});

describe("skip summaries", () => {
  it("explains each condition without quoting anything from the conversation", () => {
    expect(skipSummary({ type: "minMessages", count: 4 })).toBe("Skipped — minimum 4 messages not met");
    expect(skipSummary({ type: "minCallDuration", seconds: 10 })).toBe("Skipped — minimum 10s call duration not met");
    expect(skipSummary({ type: "endedReason", operator: "oneOf", values: ["x"] }))
      .toBe("Skipped — the call did not end for one of the required reasons");
    expect(skipSummary({ type: "endedReason", operator: "notOneOf", values: ["x"] }))
      .toBe("Skipped — the call ended for an excluded reason");
  });

  it("explains the runtime default in terms a customer did not configure", () => {
    expect(skipSummary({ type: "minMessages", count: RUNTIME_DEFAULT_MIN_MESSAGES }))
      .toContain("no messages to extract from");
  });
});
