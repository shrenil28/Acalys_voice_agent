import { describe, expect, it } from "vitest";
import { RUNTIME_VARIABLE_CATALOG } from "../../src/modules/runtime/runtime-variable-catalog.js";

describe("runtime variable catalog", () => {
  it("contains each authoritative built-in exactly once and never asks callers for one", () => {
    const paths = RUNTIME_VARIABLE_CATALOG.map((entry) => entry.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toEqual(expect.arrayContaining([
      "now", "date", "time", "month", "day", "year",
      "customer.number", "phoneNumber.number", "call.id", "transport.conversationType",
    ]));
    expect(RUNTIME_VARIABLE_CATALOG.every((entry) => entry.builtIn && !entry.callerValueRequired)).toBe(true);
  });
});
