import { describe, expect, it } from "vitest";
import { CALL_PATHS } from "../../src/openapi/call.openapi.js";

describe("selected Call filter-option OpenAPI contract", () => {
  it("documents bounded Calls-domain hydration separately from search", () => {
    const operation = CALL_PATHS["/dashboard/v1/logs/calls/filter-options/selected"]?.get;
    expect(operation).toBeDefined();
    expect(operation.security).toEqual([{ DashboardSession: [] }]);
    expect(operation.description).toContain("Calls-log option domain");
    expect(operation.description).toContain("same-organization resources never referenced by a Call");
    expect(operation.description).toContain("silently omitted");
    expect(operation.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "kind", in: "query", required: true }),
      expect.objectContaining({
        name: "ids",
        in: "query",
        required: true,
        schema: expect.objectContaining({ type: "array", minItems: 1, maxItems: 100 }),
      }),
    ]));
    expect(operation.responses["200"].description).toContain("Calls-log option domain");
    expect(operation.responses["200"].description).toContain("non-Call-visible");
    expect(operation.responses["200"].content["application/json"].schema).toEqual({
      type: "array",
      items: { $ref: "#/components/schemas/CallFilterOption" },
    });
    expect(operation.responses["422"]).toBeDefined();
  });
});
