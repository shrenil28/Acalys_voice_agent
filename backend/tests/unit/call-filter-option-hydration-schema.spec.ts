import { describe, expect, it } from "vitest";
import { DashboardCallSelectedFilterOptionsQuerySchema } from "../../src/modules/calls/call-filter-option-hydration.schemas.js";

describe("DashboardCallSelectedFilterOptionsQuerySchema", () => {
  it("normalizes comma/repeated selected IDs deterministically", () => {
    expect(DashboardCallSelectedFilterOptionsQuerySchema.parse({
      kind: "squad",
      ids: [" sqd_b,sqd_a ", "sqd_b"],
    })).toEqual({ kind: "squad", ids: ["sqd_a", "sqd_b"] });
  });

  it("requires at least one selected ID and bounds hydration to 100 unique inputs", () => {
    expect(DashboardCallSelectedFilterOptionsQuerySchema.safeParse({ kind: "squad", ids: "" }).success).toBe(false);
    const tooMany = Array.from({ length: 101 }, (_, index) => `sqd_${index}`).join(",");
    expect(DashboardCallSelectedFilterOptionsQuerySchema.safeParse({ kind: "squad", ids: tooMany }).success).toBe(false);
  });

  it("rejects unknown query fields", () => {
    expect(DashboardCallSelectedFilterOptionsQuerySchema.safeParse({
      kind: "squad",
      ids: "sqd_a",
      q: "support",
    }).success).toBe(false);
  });
});
