import { describe, expect, it } from "vitest";
import {
  AssistantVersionSnapshotSchema,
  PatchAssistantVersionSchema,
  PublishAssistantDraftSchema,
} from "../../src/modules/assistants/assistant-version.schemas.js";
import {
  DEFAULT_ADVANCED,
  DEFAULT_ANALYSIS,
  DEFAULT_MODEL,
  DEFAULT_TRANSCRIBER,
  DEFAULT_VOICE,
} from "../../src/modules/assistants/assistant.defaults.js";

function validSnapshot() {
  return {
    schemaVersion: 1 as const,
    name: "Support",
    transcriber: DEFAULT_TRANSCRIBER,
    model: DEFAULT_MODEL,
    voice: DEFAULT_VOICE,
    tools: [{ type: "endCall" as const, name: "End Call", description: "Ends the call", enabled: true }],
    analysis: DEFAULT_ANALYSIS,
    advanced: DEFAULT_ADVANCED,
    files: [],
  };
}

describe("assistant version schemas", () => {
  it("accepts a secret-free immutable snapshot shape", () => {
    expect(AssistantVersionSnapshotSchema.parse(validSnapshot()).schemaVersion).toBe(1);
  });

  it("rejects server secrets from history rather than silently stripping them", () => {
    const snapshot = validSnapshot() as Record<string, any>;
    snapshot.advanced = { ...snapshot.advanced, serverUrlSecret: "must-never-enter-history" };
    expect(() => AssistantVersionSnapshotSchema.parse(snapshot)).toThrow();
  });

  it("rejects inline tool ids so restore cannot resurrect historical identities", () => {
    const snapshot = validSnapshot() as Record<string, any>;
    snapshot.tools = [{ id: "tool_old", type: "endCall", name: "End Call", description: "Ends", enabled: true }];
    expect(() => AssistantVersionSnapshotSchema.parse(snapshot)).toThrow();
  });

  it("requires metadata PATCH to make an actual change", () => {
    expect(() => PatchAssistantVersionSchema.parse({})).toThrow();
    expect(PatchAssistantVersionSchema.parse({ description: "Release candidate" })).toEqual({ description: "Release candidate" });
  });

  it("supports strict normal-publish metadata while keeping empty Quick Publish valid", () => {
    expect(PublishAssistantDraftSchema.parse({})).toEqual({});
    expect(PublishAssistantDraftSchema.parse({ name: "Release 4", description: "Reviewed", reviewToken: "opaque-review" })).toEqual({
      name: "Release 4",
      description: "Reviewed",
      reviewToken: "opaque-review",
    });
    expect(() => PublishAssistantDraftSchema.parse({ name: "" })).toThrow();
    expect(() => PublishAssistantDraftSchema.parse({ reviewToken: "" })).toThrow();
    expect(() => PublishAssistantDraftSchema.parse({ reviewToken: "x".repeat(1025) })).toThrow();
    expect(() => PublishAssistantDraftSchema.parse({ unknown: true })).toThrow();
  });
});
