import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type {
  RealtimeSession, RuntimeModelRequest, RuntimeModelResponse, RuntimeTranscript, RuntimeVoiceRequest, TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";
import { RuntimeSession, normalizeSpokenText } from "../../src/modules/runtime/runtime-session.js";
import type { ResolvedControlTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import type { ResolvedToolMessage } from "../../src/modules/runtime/runtime-tool-messages.js";
import { buildRuntimeToolSet, runtimeToolSetIssues } from "../../src/modules/runtime/runtime-tools.js";

/*
 * Hanging up, as the Assistant does it: an End Call Tool (inline or reusable, with its own
 * lifecycle line), the Assistant's end-call message, and end-call phrases heard in its replies.
 */

function snapshot(advanced: Partial<AssistantVersionSnapshot["advanced"]> = {}, inlineEndCall = true): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Hangup", reusableTools: [], files: [],
    tools: inlineEndCall ? [{ id: "t1", type: "endCall", name: "End call", functionName: "end_call", description: "", enabled: true }] : [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "model", temperature: 0, systemPrompt: "prompt", firstMessage: "hello", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "voice", name: "Voice" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 120, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false, ...advanced },
  } as unknown as AssistantVersionSnapshot;
}

const startLine = (content: string): ResolvedToolMessage => ({
  trigger: "request-start", option: "custom", variantMode: false, variants: [], content, waitForSpoken: true,
  aiGenerated: false, endCallAfterSpoken: false, timingMs: 0, conditions: [],
});

function hangupTool(messages: ResolvedToolMessage[] = []): ResolvedControlTool {
  return { toolId: "tool_end", versionId: "tv_end", name: "hang_up", description: "", messages, control: { kind: "endCall" } };
}

function harness(version: AssistantVersionSnapshot, replies: RuntimeModelResponse[], control: ResolvedControlTool[] = []) {
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  const realtime: RealtimeSession = {
    onParticipantAudio: () => undefined, onParticipantSpeechStart: () => undefined,
    onParticipantLeft: () => undefined, onError: () => undefined,
    publishAudio: vi.fn(async () => undefined), clearPublishedAudio: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined), awaitPlayout: vi.fn(async () => "played" as const),
  };
  const transcriber: TranscriberSession = {
    onTranscript: (handler) => { transcriptHandler = handler; },
    onSpeechStart: () => undefined, onError: () => undefined,
    send: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
  };
  const queue = [...replies];
  const model = {
    generate: vi.fn(async (_request: RuntimeModelRequest): Promise<RuntimeModelResponse> =>
      queue.shift() ?? { text: "Anything else?", toolCalls: [] }),
  };
  const spoken: string[] = [];
  const voice = {
    synthesize: vi.fn(async function* (request: RuntimeVoiceRequest) {
      spoken.push(request.text);
      yield { data: new Uint8Array(2), sampleRateHz: 24_000, channels: 1 as const };
    }),
  };
  const admission = { orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "version", snapshot: version };
  const tools = buildRuntimeToolSet(version, {
    tools: [], control, client: { send: async () => ({ outcome: "error" as const, reason: "not_configured" as const }) },
  });
  const session = new RuntimeSession(admission as never, {
    realtime: { open: vi.fn(async () => realtime) }, transcriber: { open: vi.fn(async () => transcriber) }, model, voice,
  }, tools);
  return { session, spoken, model, tools, say: (text: string) => transcriptHandler({ text, isFinal: true }) };
}

const endCall = (name = "end_call"): RuntimeModelResponse => ({ text: "", toolCalls: [{ callId: "c1", name, arguments: "{}" }] });

describe("the Assistant hanging up", () => {
  it("says its end-call message, with the Call's variables, as it ends the call", async () => {
    const h = harness(snapshot({ endCallMessage: "Thanks for calling. Goodbye!" }), [endCall()]);
    await h.session.start();
    await h.say("That's all, thanks");
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "assistant_ended" });
    expect(h.spoken).toEqual(["Thanks for calling. Goodbye!"]);
    expect(h.session.history().at(-1)).toEqual({ role: "assistant", content: "Thanks for calling. Goodbye!" });
  });

  it("hangs up after whatever it last said when there is no end-call message", async () => {
    const h = harness(snapshot(), [endCall()]);
    await h.session.start();
    await h.say("Bye");
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "assistant_ended" });
    expect(h.spoken).toEqual([]);
  });

  it("ends the call once it has said an end-call phrase, whatever the case or punctuation", async () => {
    const h = harness(snapshot({ endCallPhrases: ["have a great day"] }, false), [{ text: "You're all set. Have a GREAT day!", toolCalls: [] }]);
    await h.session.start();
    await h.say("Thanks");
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "end_call_phrase" });
    expect(h.spoken.join(" ")).toContain("Have a GREAT day!");
  });

  it("keeps talking when no phrase was said", async () => {
    const h = harness(snapshot({ endCallPhrases: ["goodbye"] }, false), [{ text: "Happy to help with that.", toolCalls: [] }]);
    await h.session.start();
    await h.say("Can you help?");
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(h.model.generate).toHaveBeenCalledTimes(1);
    await h.session.stop();
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "stopped" });
  });

  it("runs a reusable End Call Tool: advertised, its start line spoken, then the call ends", async () => {
    const tool = hangupTool([startLine("One moment while I end the call.")]);
    const h = harness(snapshot({}, false), [endCall("hang_up")], [tool]);
    expect(h.tools.definitions.map((definition) => definition.name)).toEqual(["hang_up"]);
    expect(h.tools.speechPolicy("hang_up")).toBe("safe-preamble");
    await h.session.start();
    await h.say("I'm done");
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "assistant_ended" });
    expect(h.spoken).toEqual(["One moment while I end the call."]);
  });

  it("holds a reusable End Call Tool to the same name rules as every other Tool", () => {
    expect(runtimeToolSetIssues(snapshot({}, true), [], [], [hangupTool()])).toEqual([]);
    expect(runtimeToolSetIssues(snapshot({}, true), [], [], [{ ...hangupTool(), name: "end_call" }]))
      .toContain("duplicate_model_tool_name");
  });
});

describe("spoken text normalization", () => {
  it("ignores case, punctuation and spacing, and keeps letters of every script", () => {
    expect(normalizeSpokenText("  Have a GREAT   day!!  ")).toBe("have a great day");
    expect(normalizeSpokenText("¡Adiós, que te vaya bien!")).toBe("adiós que te vaya bien");
    expect(normalizeSpokenText("It's been great.")).toBe("it's been great");
  });
});
