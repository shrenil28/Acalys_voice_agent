import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type {
  RealtimeSession, RuntimeAudioFrame, RuntimeModelRequest, RuntimeModelResponse, RuntimeToolCall,
  RuntimeTranscript, RuntimeVoiceRequest, TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";
import type { RuntimeHttpToolRequest } from "../../src/modules/runtime/runtime-http-tool-client.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";
import type { ResolvedToolMessage } from "../../src/modules/runtime/runtime-tool-messages.js";
import type { ResolvedRuntimeTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import { NO_SHARED_CONTEXT } from "../../src/modules/runtime/tool-call-codecs.js";

/*
 * A line the Tool's server returns for one call is spoken in place of the configured complete line,
 * exactly as a configured line would be: recorded as what the Assistant said, and the model is not
 * asked again. The session also hands the Tool the call's context, which the codec gates.
 */

const frameOf = (text: string): RuntimeAudioFrame => ({ data: new TextEncoder().encode(text), sampleRateHz: 24_000, channels: 1 });

function snapshot(): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Support", reusableTools: [], files: [], tools: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "model", temperature: 0, systemPrompt: "prompt", firstMessage: "hello", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "voice", name: "Voice" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  };
}

const SILENT_START: ResolvedToolMessage = {
  trigger: "request-start", option: "none", variantMode: false, variants: [], content: "", waitForSpoken: false,
  aiGenerated: false, endCallAfterSpoken: false, timingMs: 1_000, conditions: [],
};

function harness(serverBody: unknown, messages: ResolvedToolMessage[] = [SILENT_START]) {
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  const realtime: RealtimeSession = {
    onParticipantAudio: () => undefined, onParticipantSpeechStart: () => undefined, onParticipantLeft: () => undefined, onError: () => undefined,
    publishAudio: vi.fn(async () => undefined), clearPublishedAudio: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
    awaitPlayout: vi.fn(async () => "played" as const),
  };
  const transcriber: TranscriberSession = {
    onTranscript: (handler) => { transcriptHandler = handler; }, onSpeechStart: () => undefined, onError: () => undefined,
    send: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
  };
  const model = { generate: vi.fn(async (_input: RuntimeModelRequest, _signal: AbortSignal): Promise<RuntimeModelResponse> => ({ text: "answer", toolCalls: [] })) };
  const voice = { synthesize: vi.fn(async function* (input: RuntimeVoiceRequest, _signal: AbortSignal) { yield frameOf(input.text); }) };
  const sent: RuntimeHttpToolRequest[] = [];
  const tool: ResolvedRuntimeTool = {
    toolId: "tool_1", versionId: "toolv_1", name: "book_table", description: "Book a table.",
    parameters: { type: "object", properties: {}, additionalProperties: true },
    url: "https://tools.example.com/webhook", method: "POST", timeoutMs: 5_000, headers: {},
    staticFields: [], responseVariables: [], aliases: [], encryptedPaths: [], requireStaticEgress: false, credential: null,
    async: false, messages, protocol: "tool-call-envelope",
    sharedContext: { ...NO_SHARED_CONTEXT, conversation: true },
    destination: "tool", signingSecret: null,
  };
  const version = snapshot();
  const tools = buildRuntimeToolSet(version, {
    tools: [tool],
    client: { send: vi.fn(async (input: RuntimeHttpToolRequest) => { sent.push(input); return { outcome: "ok" as const, statusCode: 200, body: JSON.stringify(serverBody), truncated: false }; }) },
  });
  const session = new RuntimeSession({
    orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "version", snapshot: version, complianceMode: "off",
    transport: { type: "web" },
  }, { realtime: { open: vi.fn(async () => realtime) }, transcriber: { open: vi.fn(async () => transcriber) }, model, voice }, tools);
  const spoken = () => vi.mocked(realtime.publishAudio).mock.calls.map(([frame]) => new TextDecoder().decode(frame.data));
  return { session, model, sent, spoken, transcript: (value: RuntimeTranscript) => transcriptHandler(value) };
}

const bookCall: RuntimeToolCall = { callId: "call_1", name: "book_table", arguments: "{}" };

describe("a Tool server's spoken line", () => {
  it("replaces the configured complete line, is recorded, and ends the turn without asking the model again", async () => {
    const configuredComplete: ResolvedToolMessage = { ...SILENT_START, trigger: "request-complete", option: "custom", content: "Configured line." };
    const h = harness(
      { results: [{ toolCallId: "call_1", result: "booked", spoken: { kind: "complete", text: "You're booked for seven." } }] },
      [SILENT_START, configuredComplete],
    );
    h.model.generate.mockResolvedValueOnce({ text: "", toolCalls: [bookCall] });
    await h.session.start();
    await h.transcript({ text: "book a table for seven", isFinal: true });

    expect(h.spoken()).toEqual(["You're booked for seven."]);
    expect(h.model.generate).toHaveBeenCalledOnce();
    expect(h.session.history().at(-1)).toEqual({ role: "assistant", content: "You're booked for seven." });
  });

  it("hands the Tool the call's context, gated by what it opted into", async () => {
    const h = harness({ results: [{ toolCallId: "call_1", result: "booked" }] });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [bookCall] })
      .mockResolvedValueOnce({ text: "Done.", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "book a table for seven", isFinal: true });

    const envelope = JSON.parse(h.sent[0]!.body!);
    expect(envelope.call).toEqual({ id: "call", type: "web", status: "in-progress" });
    expect(envelope.assistant).toEqual({ id: null, name: "Support", versionId: "version" });
    expect(envelope.conversation.messages).toEqual([{ role: "user", content: "book a table for seven" }]);
  });
});
