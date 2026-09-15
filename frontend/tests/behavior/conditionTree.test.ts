import { describe, expect, it } from "vitest";
import {
  exportRejectionPlan,
  importRejectionPlan,
  rejectionPlanIssue,
} from "@/features/conditions/condition-tree";
import type { ConditionPosition, RejectionPlan, RuntimeCondition } from "@/types/acalys-tool";

/*
 * The condition tree the editor holds (owner decisions, 15 September 2026): checked the way the server
 * checks it, so only a plan that would save is committed, and imported from JSON onto the same tree.
 */

const regex = (pattern: string, position: ConditionPosition = "last"): RuntimeCondition =>
  ({ kind: "regex", pattern, role: "user", position, negate: false });
const group = (conditions: RuntimeCondition[]): RuntimeCondition => ({ kind: "group", operator: "or", conditions, negate: false });
const plan = (conditions: RuntimeCondition[], overrides: Partial<RejectionPlan> = {}): RejectionPlan =>
  ({ mode: "on-condition", operator: "and", message: "", conditions, ...overrides });

describe("checking a rejection plan before it saves", () => {
  it("accepts a complete plan, including message indexes and nested groups", () => {
    expect(rejectionPlanIssue(plan([regex("cancel", -2), group([regex("manager"), { kind: "template", expression: "{% if vip %}true{% endif %}", negate: true }])]))).toBeNull();
    expect(rejectionPlanIssue({ mode: "never", conditions: [], operator: "and", message: "" })).toBeNull();
  });

  it("names what the server would refuse", () => {
    expect(rejectionPlanIssue(plan([]))).toContain("at least one condition");
    expect(rejectionPlanIssue(plan([regex("")]))).toContain("needs a pattern");
    expect(rejectionPlanIssue(plan([regex("(unclosed")]))).toContain("not a valid regular expression");
    expect(rejectionPlanIssue(plan([regex("x", 200)]))).toContain("message index");
    expect(rejectionPlanIssue(plan([group([])]))).toContain("at least one condition");
    expect(rejectionPlanIssue(plan([{ kind: "template", expression: " ", negate: false }]))).toContain("expression");
  });

  it("refuses a fifth level of nesting", () => {
    const four = group([group([group([regex("x")])])]);
    expect(rejectionPlanIssue(plan([four]))).toBeNull();
    expect(rejectionPlanIssue(plan([group([four])]))).toContain("4 levels");
  });
});

describe("importing and exporting a plan as JSON", () => {
  it("round-trips the canonical tree", () => {
    const original = plan([regex("cancel", -1), group([regex("refund", "any")])], { operator: "or", message: "Not yet." });
    expect(importRejectionPlan(exportRejectionPlan(original))).toEqual({ ok: true, plan: original });
  });

  it("fills the defaults the server fills, so a Vapi-shaped condition reads the same way", () => {
    const imported = importRejectionPlan(JSON.stringify({ mode: "on-condition", conditions: [{ kind: "regex", pattern: "cancel" }] }));
    expect(imported).toEqual({
      ok: true,
      plan: { mode: "on-condition", operator: "and", message: "", conditions: [{ kind: "regex", pattern: "cancel", role: "any", position: "any", negate: false }] },
    });
  });

  it("refuses anything outside the shape with the reason, rather than dropping it", () => {
    expect(importRejectionPlan("nope")).toMatchObject({ ok: false, error: "This is not valid JSON." });
    expect(importRejectionPlan(JSON.stringify({ mode: "on-condition", conditions: [], extra: 1 }))).toMatchObject({ ok: false });
    expect(importRejectionPlan(JSON.stringify({ mode: "on-condition", conditions: [{ kind: "regex", pattern: "x", target: { role: "user" } }] }))).toMatchObject({ ok: false });
    expect(importRejectionPlan(JSON.stringify({ mode: "on-condition", conditions: [{ kind: "liquid", liquid: "true" }] }))).toMatchObject({ ok: false });
    expect(importRejectionPlan(JSON.stringify({ mode: "on-condition", conditions: [{ kind: "regex", pattern: "" }] }))).toMatchObject({ ok: false, error: "Every regex condition needs a pattern." });
  });
});
