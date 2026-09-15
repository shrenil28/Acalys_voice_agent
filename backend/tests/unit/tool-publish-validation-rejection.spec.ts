import { describe, expect, it } from "vitest";
import { publishValidation } from "../../src/modules/tools/tool.service.js";

/*
 * Publishing a Tool's rejection plan (owner decisions, 15 September 2026): policy the runtime must be
 * able to enforce. A plan is refused on a Tool type whose runtime does not honour it, and a pattern that
 * could backtrack on a live turn or Liquid that does not parse never reaches a Call.
 */

function entity(apiType: string, rejectionPlan: unknown) {
  return {
    name: "cancel_order",
    apiType,
    async: false,
    strict: false,
    parameters: { locked: false, properties: [] },
    sip: { headers: { properties: [] } },
    query: { knowledgeBases: [] },
    voicemail: { mode: "custom", script: "Hi" },
    fn: {
      serverUrl: "https://tools.example.com/webhook", requestUrl: "https://tools.example.com/api", headers: [], timeoutSec: 20,
      responseVariables: [], aliases: [],
    },
    rejectionPlan,
  };
}

const regex = (pattern: string) => ({ kind: "regex", pattern, role: "user", position: -1, negate: false });
const template = (expression: string) => ({ kind: "template", expression, negate: false });
const onCondition = (conditions: unknown[], message = "") => ({ mode: "on-condition", operator: "and", message, conditions });

describe("publishing a rejection plan", () => {
  it("accepts a bounded plan on every Tool type that honours it", () => {
    const plan = onCondition([regex("\\bcancel\\b"), { kind: "group", operator: "or", negate: false, conditions: [template("{% if tier == 'gold' %}true{% endif %}")] }], "Sorry {{ first_name }}.");
    for (const apiType of ["function", "apiRequest", "voicemail"]) {
      expect(publishValidation(entity(apiType, plan)), apiType).toEqual({});
    }
  });

  it("refuses a plan on a Tool type whose runtime would never enforce it", () => {
    for (const apiType of ["transferCall", "sms", "query"]) {
      expect(publishValidation(entity(apiType, onCondition([regex("cancel")])))["rejectionPlan"], apiType).toBeDefined();
    }
    // A never plan changes nothing, so it is not a control the customer believes is on.
    expect(publishValidation(entity("sms", { mode: "never", conditions: [], operator: "and", message: "" }))["rejectionPlan"]).toBeUndefined();
  });

  it("refuses unbounded patterns by their path, nested groups included", () => {
    const plan = onCondition([
      regex("(a+)+$"),
      { kind: "group", operator: "and", negate: false, conditions: [regex("ok"), regex("(\\w)\\1")] },
    ]);
    const issues = publishValidation(entity("function", plan));
    expect(issues["rejectionPlan.conditions.0.pattern"]).toBeDefined();
    expect(issues["rejectionPlan.conditions.1.conditions.1.pattern"]).toBeDefined();
    expect(issues["rejectionPlan.conditions.1.conditions.0.pattern"]).toBeUndefined();
  });

  it("refuses Liquid that does not parse, in a condition or the message", () => {
    const issues = publishValidation(entity("apiRequest", onCondition([template("{% if tier %}true")], "Sorry {{ first_name")));
    expect(issues["rejectionPlan.conditions.0.expression"]).toBeDefined();
    expect(issues["rejectionPlan.message"]).toBeDefined();
  });
});
