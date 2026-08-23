import { describe, expect, it } from "vitest";
import {
  AssistantRuntimeResolveInputSchema,
  AssistantRuntimeVersionLabelSchema,
} from "../../src/modules/assistants/assistant-runtime.schemas.js";

describe("Assistant runtime version request contract", () => {
  it.each(["v1", "v2", "v999999"])("accepts canonical published version label %s", (label) => {
    expect(AssistantRuntimeVersionLabelSchema.safeParse(label).success).toBe(true);
  });

  it.each(["", "1", "V1", "v0", "v01", "v-1", "v1.0", "latest", "draft"])("rejects non-version label %s", (label) => {
    expect(AssistantRuntimeVersionLabelSchema.safeParse(label).success).toBe(false);
  });

  it("allows explicit published versions for outbound and web calls", () => {
    expect(AssistantRuntimeResolveInputSchema.safeParse({ source: "outbound", assistantVersion: "v3" }).success).toBe(true);
    expect(AssistantRuntimeResolveInputSchema.safeParse({ source: "web", assistantVersion: "v3" }).success).toBe(true);
  });

  it("forbids selecting an Assistant version for inbound calls", () => {
    const parsed = AssistantRuntimeResolveInputSchema.safeParse({ source: "inbound", assistantVersion: "v3" });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues[0]?.path).toEqual(["assistantVersion"]);
  });
});
