import { describe, expect, it } from "vitest";
import {
  aliasIssue,
  validateHandoffTool,
  type HandoffIssue,
} from "@/features/squads/handoff-validation";
import {
  newExtractionField,
  newHandoffTool,
  newMemberDestination,
  type ExtractionField,
  type SquadHandoffTool,
} from "@/types/acalys-squad";

/**
 * Without these, the first sign of a malformed alias or a repeated extracted name is the
 * control plane rejecting the save of the entire Squad, reported against a JSON path the user
 * never sees. The rules mirror the server exactly; the point is only WHERE they are reported.
 */

function field(name: string, over: Partial<ExtractionField> = {}): ExtractionField {
  return { ...newExtractionField(), name, ...over };
}

function tool(over: Partial<SquadHandoffTool> = {}): SquadHandoffTool {
  return { ...newHandoffTool(), ...over };
}

const withExtraction = (fields: ExtractionField[]) =>
  tool({ destinations: [{ ...newMemberDestination("scheduler"), extraction: fields }] });

const messages = (issues: HandoffIssue[]) => issues.map((issue) => issue.message);

describe("alias validation", () => {
  it("accepts a well-formed alias", () => {
    expect(validateHandoffTool(tool({ variableAliases: [{ name: "fullName", expression: "{{a}} {{b}}" }] })))
      .toEqual([]);
  });

  it.each([
    ["1name", "starts with a digit"],
    ["has-hyphen", "contains a hyphen"],
    ["has space", "contains a space"],
    ["a".repeat(41), "exceeds 40 characters"],
  ])("rejects %s because it %s", (name) => {
    const issues = validateHandoffTool(tool({ variableAliases: [{ name, expression: "x" }] }));
    expect(aliasIssue(issues, 0, "name")).toBeDefined();
  });

  it("accepts exactly 40 characters", () => {
    expect(validateHandoffTool(tool({ variableAliases: [{ name: `a${"b".repeat(39)}`, expression: "x" }] })))
      .toEqual([]);
  });

  it("reports an empty name and an empty expression separately", () => {
    const issues = validateHandoffTool(tool({ variableAliases: [{ name: "", expression: "  " }] }));
    expect(aliasIssue(issues, 0, "name")).toBeDefined();
    expect(aliasIssue(issues, 0, "expression")).toBeDefined();
  });

  it("flags a repeated alias name, which silently overwrites the earlier definition", () => {
    const issues = validateHandoffTool(tool({
      variableAliases: [
        { name: "summary", expression: "one" },
        { name: "summary", expression: "two" },
      ],
    }));
    expect(aliasIssue(issues, 1, "name")?.message).toContain("Duplicate");
    // The first definition is not itself malformed.
    expect(aliasIssue(issues, 0, "name")).toBeUndefined();
  });

  /**
   * An alias that overwrites a variable from a DIFFERENT producer is legal, intended runtime
   * behaviour. Reporting it would forbid something the platform supports on purpose.
   */
  it("does not flag an alias that shadows an extracted variable", () => {
    const shadowing = tool({
      variableAliases: [{ name: "customerName", expression: "{{firstName}}" }],
      destinations: [{ ...newMemberDestination("scheduler"), extraction: [field("customerName")] }],
    });
    expect(validateHandoffTool(shadowing)).toEqual([]);
  });
});

describe("extraction validation", () => {
  it("accepts well-formed sibling names", () => {
    expect(validateHandoffTool(withExtraction([field("customerName"), field("preferredDate")]))).toEqual([]);
  });

  it("flags a duplicate sibling name", () => {
    expect(messages(validateHandoffTool(withExtraction([field("date"), field("date")]))))
      .toEqual(['Duplicate extracted variable "date".']);
  });

  it("flags an unnamed field", () => {
    expect(validateHandoffTool(withExtraction([field("")]))).toHaveLength(1);
  });

  it("flags a malformed name", () => {
    expect(validateHandoffTool(withExtraction([field("2nd choice")]))).toHaveLength(1);
  });

  it("validates an object's properties recursively", () => {
    const nested = field("customer", {
      type: "object",
      children: [field("first"), field("first")],
    });
    expect(messages(validateHandoffTool(withExtraction([nested]))))
      .toEqual(['Duplicate extracted variable "first".']);
  });

  /**
   * Array `items` are alternative shapes rather than named properties, so the control plane
   * does not name-check them -- and neither may this, or the editor would reject a plan the
   * API accepts.
   */
  it("does not name-check array item shapes", () => {
    const array = field("orders", { type: "array", children: [field(""), field("")] });
    expect(validateHandoffTool(withExtraction([array]))).toEqual([]);
  });

  it("reports issues against the destination that owns them", () => {
    const issues = validateHandoffTool(withExtraction([field("")]));
    expect(issues[0]).toMatchObject({ kind: "extraction" });
  });
});
