import { describe, expect, it } from "vitest";
import {
  AdvancedConfigSchema,
  CreateAssistantSchema,
  PatchAssistantSchema,
} from "../../src/modules/assistants/assistant.schemas.js";
import { DEFAULT_ADVANCED } from "../../src/modules/assistants/assistant.defaults.js";

describe("assistant API schemas", () => {
  it("keeps the create draft minimal and rejects unknown client-owned fields", () => {
    expect(CreateAssistantSchema.parse({ name: "Riley" })).toEqual({ name: "Riley" });
    expect(() => CreateAssistantSchema.parse({ name: "Riley", id: "client-owned" })).toThrow();
    expect(() => CreateAssistantSchema.parse({ orgId: "org_from_body" })).toThrow();
  });

  it("requires PATCH to mutate at least one field", () => {
    expect(() => PatchAssistantSchema.parse({})).toThrow();
    expect(PatchAssistantSchema.parse({ model: { temperature: 0.2 } })).toEqual({ model: { temperature: 0.2 } });
  });

  it("bounds each timeout without inventing a cross-field constraint absent from the frontend type", () => {
    expect(AdvancedConfigSchema.parse({ ...DEFAULT_ADVANCED, serverUrlSecret: "" })).toBeTruthy();
    expect(AdvancedConfigSchema.parse({ ...DEFAULT_ADVANCED, silenceTimeoutSeconds: 700, maxDurationSeconds: 600, serverUrlSecret: "" })).toBeTruthy();
    expect(() => AdvancedConfigSchema.parse({ ...DEFAULT_ADVANCED, silenceTimeoutSeconds: 3_601, serverUrlSecret: "" })).toThrow();
    expect(() => AdvancedConfigSchema.parse({ ...DEFAULT_ADVANCED, maxDurationSeconds: 86_401, serverUrlSecret: "" })).toThrow();
  });

  it("allows empty server URL but rejects malformed remote URLs", () => {
    expect(AdvancedConfigSchema.parse({ ...DEFAULT_ADVANCED, serverUrl: "", serverUrlSecret: "" }).serverUrl).toBe("");
    expect(() => AdvancedConfigSchema.parse({ ...DEFAULT_ADVANCED, serverUrl: "not-a-url", serverUrlSecret: "" })).toThrow();
  });
});
