import { describe, expect, it } from "vitest";
import { ReplaceAssistantToolBindingsSchema } from "../../src/modules/assistants/assistant-tool-binding.schemas.js";

describe("Assistant reusable Tool binding schema", () => {
  it("accepts Latest and pinned selections with the Vapi versioning invariants", () => {
    expect(ReplaceAssistantToolBindingsSchema.parse({ bindings: [
      { toolId: "tool_a", versionMode: "latest" },
      { toolId: "tool_b", versionMode: "pinned", toolVersionId: "toolv_1" },
    ] })).toEqual({ bindings: [
      { toolId: "tool_a", versionMode: "latest" },
      { toolId: "tool_b", versionMode: "pinned", toolVersionId: "toolv_1" },
    ] });
  });

  it("rejects a Tool attached twice and invalid Latest/pinned combinations", () => {
    expect(() => ReplaceAssistantToolBindingsSchema.parse({ bindings: [
      { toolId: "tool_a", versionMode: "latest", toolVersionId: "toolv_1" },
    ] })).toThrow();
    expect(() => ReplaceAssistantToolBindingsSchema.parse({ bindings: [
      { toolId: "tool_a", versionMode: "pinned" },
    ] })).toThrow();
    expect(() => ReplaceAssistantToolBindingsSchema.parse({ bindings: [
      { toolId: "tool_a", versionMode: "latest" },
      { toolId: "tool_a", versionMode: "latest" },
    ] })).toThrow();
  });
});
