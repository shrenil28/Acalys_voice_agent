import { describe, expect, it } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import { RuntimeSquadResolutionService } from "../../src/modules/runtime/runtime-squad-resolution.service.js";

const assistant: AssistantVersionSnapshot = {
  schemaVersion: 2,
  name: "Inline",
  reusableTools: [], tools: [], files: [],
  transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
  model: { provider: "openai", model: "gpt", temperature: 0, systemPrompt: "", firstMessage: "", firstMessageMode: "user-speaks-first" },
  voice: { provider: "openai", voiceId: "voice", name: "Voice" },
  analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
  advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
};

const resolver = new RuntimeSquadResolutionService({} as never, {} as never, {} as never);

describe("inline Squad prototype safety", () => {
  it.each(["__proto__", "constructor", "prototype"])("rejects nested %s keys", async (key) => {
    const hostile = JSON.parse(JSON.stringify({ members: [{ memberName: "inline", assistant, assistantOverrides: {} }] }));
    hostile.members[0].assistantOverrides = JSON.parse(`{"${key}":{"polluted":true}}`);
    await expect(resolver.resolveTransientSquad(hostile)).rejects.toMatchObject({ code: "TRANSIENT_SQUAD_INVALID" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
