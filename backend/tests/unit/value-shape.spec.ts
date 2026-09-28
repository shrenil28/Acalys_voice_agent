import { describe, expect, it } from "vitest";
import { shapeOf } from "../../scripts/lib/value-shape.js";

describe("capturing a response's shape", () => {
  it("keeps field names and types, and no value at all", () => {
    const report = {
      data: {
        id: "rpt_1", status: "COMPLETE", report_url: "https://files.example/secret.csv",
        result: { calls: [{ cld: "+14155550123", cost: "0.0106", seconds: 60, billable: true, tags: null }] },
        connections: [],
      },
    };
    const shape = shapeOf(report);
    expect(shape).toEqual({
      data: {
        id: "string", status: "string", report_url: "string",
        result: { calls: [{ cld: "string", cost: "string", seconds: "number", billable: "boolean", tags: "null" }] },
        connections: [],
      },
    });
    const text = JSON.stringify(shape);
    for (const secret of ["+14155550123", "0.0106", "secret.csv", "rpt_1", "COMPLETE"]) expect(text).not.toContain(secret);
  });
});
