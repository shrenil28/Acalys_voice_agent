import { describe, expect, it } from "vitest";
import { comparableAssistantSnapshots, diffJson } from "../../src/modules/assistants/assistant-version-diff.js";

describe("assistant version structural diff", () => {
  it("emits deterministic nested JSON-pointer changes", () => {
    expect(diffJson(
      { name: "Before", model: { temperature: 0.2 }, tags: ["a"] },
      { name: "After", model: { temperature: 0.3 }, tags: ["a", "b"] },
    )).toEqual([
      { path: "/model/temperature", kind: "changed", before: 0.2, after: 0.3 },
      { path: "/name", kind: "changed", before: "Before", after: "After" },
      { path: "/tags/1", kind: "added", after: "b" },
    ]);
  });

  it("escapes JSON Pointer tokens", () => {
    expect(diffJson({ "a/b~c": 1 }, { "a/b~c": 2 })).toEqual([
      { path: "/a~1b~0c", kind: "changed", before: 1, after: 2 },
    ]);
  });

  it("does not fabricate reusable Tool changes when either snapshot predates Tool-binding history", () => {
    const comparable = comparableAssistantSnapshots(
      { schemaVersion: 1, name: "A" } as any,
      { schemaVersion: 2, name: "A", reusableTools: [{ toolId: "tool_1", versionMode: "latest", toolVersionId: null }] } as any,
    );
    expect(comparable.before).not.toHaveProperty("schemaVersion");
    expect(comparable.after).not.toHaveProperty("schemaVersion");
    expect(comparable.before).not.toHaveProperty("reusableTools");
    expect(comparable.after).not.toHaveProperty("reusableTools");
    expect(diffJson(comparable.before, comparable.after)).toEqual([]);
    expect(comparable.warnings).toEqual([expect.objectContaining({
      code: "HISTORICAL_DIMENSION_UNAVAILABLE",
      path: "/reusableTools",
    })]);
  });

  it("does compare reusable Tool selections when both snapshots support them", () => {
    const comparable = comparableAssistantSnapshots(
      { schemaVersion: 2, name: "A", reusableTools: [] } as any,
      { schemaVersion: 2, name: "A", reusableTools: [{ toolId: "tool_1", versionMode: "pinned", toolVersionId: "toolver_1" }] } as any,
    );
    expect(diffJson(comparable.before, comparable.after)).toEqual([
      { path: "/reusableTools/0", kind: "added", after: { toolId: "tool_1", versionMode: "pinned", toolVersionId: "toolver_1" } },
    ]);
    expect(comparable.warnings).toEqual([]);
  });
});
