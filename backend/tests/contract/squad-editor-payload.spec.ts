import { describe, expect, it } from "vitest";
import {
  HandoffDestinationSchema,
  HandoffToolSchema,
} from "../../src/modules/squads/squad.schemas.js";

/**
 * The exact payloads the dashboard editor emits, validated against the real schema.
 *
 * This is the seam where the editor and the control plane meet, and it is where round-trip
 * bugs hide: the frontend mapping tests prove the editor produces THIS shape, and these prove
 * the control plane accepts it. Neither half alone catches a mismatch -- the editor's own
 * tests pass while every save 400s.
 *
 * Two real defects lived exactly here: a `transient-squad` destination that the mapping
 * rewrote into a nameless `member`, and an `entryMemberName` sent as "" whenever the author
 * had not named one, which is rejected because the field is optional but non-empty.
 *
 * Kept in sync by hand with `frontend/tests/behavior/SquadApiMapping.test.ts`; if the editor's
 * output changes, that suite changes with it and this one has to follow.
 */

const planFields = { condition: "", message: "", assistantOverrides: {} };

describe("destinations the editor emits", () => {
  it("accepts a member destination", () => {
    expect(HandoffDestinationSchema.safeParse({
      kind: "member", toMemberName: "scheduler", ...planFields,
    }).success).toBe(true);
  });

  it("accepts a Squad destination that names an entry member", () => {
    expect(HandoffDestinationSchema.safeParse({
      kind: "squad", toSquadId: "sqd_9", entryMemberName: "triage",
      squadOverrides: { tier: "gold" }, ...planFields,
    }).success).toBe(true);
  });

  /**
   * The common case: land on the target Squad's own entry member. The editor must OMIT the
   * field rather than send "", which is what made every such destination unsavable.
   */
  it.each(["squad", "transient-squad"] as const)(
    "accepts a %s destination with no entry member named",
    (kind) => {
      const result = HandoffDestinationSchema.safeParse({
        kind,
        ...(kind === "squad" ? { toSquadId: "sqd_9" } : { squad: { members: [] } }),
        squadOverrides: {}, ...planFields,
      });
      expect(result.success).toBe(true);
    },
  );

  it.each(["squad", "transient-squad"] as const)(
    "still rejects an empty entryMemberName on a %s destination",
    (kind) => {
      // The regression guard: omitting is correct, blanking is not, and the editor must not
      // "helpfully" send an empty string for an unset optional name.
      const result = HandoffDestinationSchema.safeParse({
        kind, entryMemberName: "",
        ...(kind === "squad" ? { toSquadId: "sqd_9" } : { squad: { members: [] } }),
        squadOverrides: {}, ...planFields,
      });
      expect(result.success).toBe(false);
    },
  );

  it("accepts an inline transient Squad", () => {
    expect(HandoffDestinationSchema.safeParse({
      kind: "transient-squad", squad: { members: [{ memberName: "intake" }] },
      entryMemberName: "intake", squadOverrides: {}, ...planFields,
    }).success).toBe(true);
  });

  it("accepts a dynamic routing destination", () => {
    expect(HandoffDestinationSchema.safeParse({
      kind: "dynamic", server: { url: "https://router.example.com" },
      parameters: { type: "object", properties: {} }, ...planFields,
    }).success).toBe(true);
  });

  it("distinguishes an absent destination plan from an empty one", () => {
    const absent = HandoffDestinationSchema.parse({ kind: "member", toMemberName: "a", ...planFields });
    const empty = HandoffDestinationSchema.parse({
      kind: "member", toMemberName: "a", variableExtractionPlan: { fields: [] }, ...planFields,
    });

    // Absent inherits the tool's plan; empty is a decision to extract nothing.
    expect(absent).not.toHaveProperty("variableExtractionPlan");
    expect(empty.variableExtractionPlan).toEqual({ fields: [] });
  });
});

describe("aliases the editor emits", () => {
  const toolWith = (variableAliases: { name: string; expression: string }[]) =>
    HandoffToolSchema.safeParse({ name: "handoff_to_specialist", variableAliases });

  it("accepts the alias shape the editor produces", () => {
    expect(toolWith([{ name: "fullName", expression: "{{firstName}} {{lastName}}" }]).success).toBe(true);
  });

  it.each(["1bad", "has-hyphen", "has space", "a".repeat(41)])(
    "rejects %s, which the editor now reports at the field",
    (name) => {
      expect(toolWith([{ name, expression: "x" }]).success).toBe(false);
    },
  );

  it("accepts a 40-character name, the editor's own boundary", () => {
    expect(toolWith([{ name: `a${"b".repeat(39)}`, expression: "x" }]).success).toBe(true);
  });
});
