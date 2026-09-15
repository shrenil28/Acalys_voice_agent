import { describe, expect, it } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type { ResolvedRuntimeTool, ResolvedVoicemailTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import {
  buildRuntimeToolSet,
  EXECUTABLE_TOOL_TYPES,
  INLINE_TOOL_SPEECH_POLICIES,
} from "../../src/modules/runtime/runtime-tools.js";
import { NO_SHARED_CONTEXT } from "../../src/modules/runtime/tool-call-codecs.js";

/*
 * The realtime tool/speech invariant: every executable Tool declares when the words the model
 * speaks beside its call may play. These tests hold the declarations to what each Tool does, and
 * make an undeclared executable Tool fail here rather than silently default at runtime.
 */

const unusedClient = { send: async () => ({ outcome: "error" as const, reason: "not_configured" as const }) };

function snapshot(): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Published", reusableTools: [], files: [],
    tools: [{ type: "endCall", name: "End Call", description: "Hang up when done.", enabled: true }],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "model", temperature: 0, systemPrompt: "prompt", firstMessage: "hello", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "voice", name: "Voice" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  };
}

const httpTool: ResolvedRuntimeTool = {
  toolId: "tool_1", versionId: "toolv_1", name: "lookup_customer", description: "Look up a customer record.",
  parameters: { type: "object", properties: { email: { type: "string" } } },
  url: "https://tools.example.com/lookup", method: "POST", timeoutMs: 5_000, headers: {},
  staticFields: [], responseVariables: [], aliases: [], encryptedPaths: [], requireStaticEgress: false, credential: null,
  async: false, messages: [], protocol: "direct", sharedContext: NO_SHARED_CONTEXT, destination: null, signingSecret: null,
};

const voicemailTool: ResolvedVoicemailTool = {
  toolId: "tool_vm", versionId: "tv_vm", name: "leave_voicemail", description: "",
  mode: "custom", script: "Hi, this is Acme about your renewal.",
};

describe("runtime Tool speech policies", () => {
  const set = buildRuntimeToolSet(snapshot(), { tools: [httpTool], voicemail: [voicemailTool], client: unusedClient });

  it("lets a farewell beside endCall play at once", () => {
    expect(set.speechPolicy("endCall")).toBe("safe-preamble");
  });

  it("holds words beside a reusable HTTP Tool until its result, since they may claim what it returns", () => {
    expect(set.speechPolicy("lookup_customer")).toBe("after-result");
  });

  it("gives a voicemail Tool the call's audio exclusively, so no model words reach a mailbox", () => {
    expect(set.speechPolicy("leave_voicemail")).toBe("exclusive");
  });

  it("declares nothing for a name that was never advertised", () => {
    expect(set.speechPolicy("does_not_exist")).toBeUndefined();
  });

  it("declares a policy for every advertised Tool", () => {
    for (const definition of set.definitions) {
      expect(set.speechPolicy(definition.name), definition.name).toBeDefined();
    }
  });

  it("declares a policy for every executable inline Tool type", () => {
    // A type added to EXECUTABLE_TOOL_TYPES without a declared policy must fail here, not run
    // with an undefined policy that the speech gate would have to guess about.
    for (const type of EXECUTABLE_TOOL_TYPES) {
      expect(INLINE_TOOL_SPEECH_POLICIES[type], type).toBeDefined();
    }
  });
});
