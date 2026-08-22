import { describe, expect, it } from "vitest";
import {
  PublicCreateAssistantSchema,
  PublicPatchAssistantSchema,
  splitPublicAssistantInput,
} from "../../src/modules/assistants/public-assistant.schemas.js";

describe("public Vapi-compatible Assistant Tool references", () => {
  it("translates legacy model.toolIds to ordered Latest references", () => {
    const input = PublicCreateAssistantSchema.parse({
      name: "Support",
      model: {
        toolIds: ["tool_a", "tool_b"],
      },
    });
    const split = splitPublicAssistantInput(input);
    expect(split.assistant).toEqual({ name: "Support" });
    expect(split.reusableTools).toEqual([
      { toolId: "tool_a" },
      { toolId: "tool_b" },
    ]);
  });

  it("preserves omitted version as Latest and supplied labels as pinned selections", () => {
    const input = PublicPatchAssistantSchema.parse({
      model: {
        temperature: 0.3,
        toolRefs: [
          { toolId: "tool_latest" },
          { toolId: "tool_pinned", version: "v3" },
        ],
      },
    });
    const split = splitPublicAssistantInput(input);
    expect(split.assistant).toEqual({ model: { temperature: 0.3 } });
    expect(split.reusableTools).toEqual([
      { toolId: "tool_latest" },
      { toolId: "tool_pinned", version: "v3" },
    ]);
  });

  it("distinguishes omitted selection from an explicit clear", () => {
    expect(splitPublicAssistantInput(PublicPatchAssistantSchema.parse({ name: "Renamed" })).reusableTools).toBeUndefined();
    expect(splitPublicAssistantInput(PublicPatchAssistantSchema.parse({ model: { toolRefs: [] } })).reusableTools).toEqual([]);
    expect(splitPublicAssistantInput(PublicPatchAssistantSchema.parse({ model: { toolIds: [] } })).reusableTools).toEqual([]);
  });

  it("rejects duplicates inside toolIds", () => {
    expect(() => PublicPatchAssistantSchema.parse({ model: { toolIds: ["tool_a", "tool_a"] } })).toThrow();
  });

  it("lets version-aware toolRefs override the same legacy toolIds entry for round-trip compatibility", () => {
    const parsed = PublicPatchAssistantSchema.parse({
      model: {
        toolIds: ["tool_a"],
        toolRefs: [{ toolId: "tool_a", version: "v2" }],
      },
    });
    expect(splitPublicAssistantInput(parsed).reusableTools).toEqual([{ toolId: "tool_a", version: "v2" }]);
  });

  it("rejects more than 100 combined reusable Tool references", () => {
    const toolIds = Array.from({ length: 60 }, (_, index) => `tool_id_${index}`);
    const toolRefs = Array.from({ length: 41 }, (_, index) => ({ toolId: `tool_ref_${index}` }));
    expect(() => PublicPatchAssistantSchema.parse({ model: { toolIds, toolRefs } })).toThrow();
  });
  it("rejects empty model objects and non-numbered Tool version labels", () => {
    expect(() => PublicPatchAssistantSchema.parse({ model: {} })).toThrow();
    expect(() => PublicPatchAssistantSchema.parse({ model: { toolRefs: [{ toolId: "tool_a", version: "latest" }] } })).toThrow();
    expect(() => PublicPatchAssistantSchema.parse({ model: { toolRefs: [{ toolId: "tool_a", version: "v0" }] } })).toThrow();
  });

});
