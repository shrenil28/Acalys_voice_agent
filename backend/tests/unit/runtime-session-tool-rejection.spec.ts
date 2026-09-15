import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type {
  RealtimeSession,
  RuntimeAudioFrame,
  RuntimeModelRequest,
  RuntimeModelResponse,
  RuntimeToolCall,
  RuntimeTranscript,
  RuntimeVoiceRequest,
  TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";
import { TOOL_CALL_REJECTED_OUTPUT, type RuntimeToolOutcome, type RuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import type { ConditionContext } from "../../src/modules/runtime/runtime-conditions.js";

/*
 * The session is the one place a rejection is decided (owner decisions, 15 September 2026). A refused call
 * never plays its start line, is never executed, is logged as rejected rather than failed, and the model
 * is told with the stable result; an authored line plays when one is set.
 */

const frame: RuntimeAudioFrame = { data: new Uint8Array([1]), sampleRateHz: 24_000, channels: 1 };

function snapshot(): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Rejecting", reusableTools: [], tools: [], files: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "model", temperature: 0, systemPrompt: "prompt", firstMessage: "", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "voice", name: "Voice" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  };
}

const cancelCall: RuntimeToolCall = { callId: "tc_1", name: "cancel_order", arguments: "{\"id\":7}" };

function harness(rejection: RuntimeToolOutcome | null, followUp = "How else can I help?") {
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  const realtime: RealtimeSession = {
    onParticipantAudio: () => undefined, onParticipantSpeechStart: () => undefined, onParticipantLeft: () => undefined, onError: () => undefined,
    publishAudio: vi.fn(async () => undefined), clearPublishedAudio: vi.fn(async () => undefined),
    awaitPlayout: vi.fn(async () => "played" as const), close: vi.fn(async () => undefined),
  };
  const transcriber: TranscriberSession = {
    onTranscript: (handler) => { transcriptHandler = handler; }, onSpeechStart: () => undefined, onError: () => undefined,
    send: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
  };
  const model = {
    generate: vi.fn(async (_input: RuntimeModelRequest, _signal: AbortSignal): Promise<RuntimeModelResponse> => ({ text: followUp, toolCalls: [] })),
  };
  model.generate.mockResolvedValueOnce({ text: "", toolCalls: [cancelCall] });
  const voice = { synthesize: vi.fn(async function* (_input: RuntimeVoiceRequest, _signal: AbortSignal) { yield frame; }) };

  const decide = vi.fn((_call: RuntimeToolCall, _context: ConditionContext) => rejection);
  const execute = vi.fn(async (): Promise<RuntimeToolOutcome> => ({ output: "HTTP 200\n{}" }));
  const lifecycle = vi.fn(() => ({ start: { text: "Let me cancel that for you.", blocking: true }, delayed: [], complete: null, failed: null }));
  const tools: RuntimeToolSet = {
    definitions: [{ name: "cancel_order", description: "Cancel an order.", parameters: { type: "object", properties: {} } }],
    speechPolicy: () => "after-result",
    execute,
    lifecycle: lifecycle as never,
    rejection: decide,
  };
  const events: Array<{ type: string; outcome?: string; errorCode?: string; payload?: Record<string, unknown> }> = [];
  const artifactLog = { append: vi.fn(async (event: (typeof events)[number]) => { events.push(event); }) };

  const session = new RuntimeSession(
    { orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "v1", snapshot: snapshot() },
    { realtime: { open: vi.fn(async () => realtime) }, transcriber: { open: vi.fn(async () => transcriber) }, model, voice },
    tools,
    undefined,
    undefined,
    undefined,
    artifactLog as never,
  );
  return { session, model, voice, decide, execute, lifecycle, events, transcript: (value: RuntimeTranscript) => transcriptHandler(value) };
}

const spoken = (h: ReturnType<typeof harness>) => h.voice.synthesize.mock.calls.map(([input]) => input.text);

describe("a rejected Tool call on a live session", () => {
  it("decides from the transcript, then never starts, speaks the start line of, or executes the call", async () => {
    const h = harness({ output: TOOL_CALL_REJECTED_OUTPUT, isError: true, rejected: true });
    await h.session.start();
    await h.transcript({ text: "please cancel order seven", isFinal: true });

    expect(h.decide).toHaveBeenCalledTimes(1);
    const [, context] = h.decide.mock.calls[0]!;
    expect(context.messages).toContainEqual({ role: "user", content: "please cancel order seven" });
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.lifecycle).not.toHaveBeenCalled();
    expect(spoken(h)).not.toContain("Let me cancel that for you.");

    // Rejected, not failed: no started or failed execution was recorded.
    const types = h.events.map((event) => event.type);
    expect(types).toContain("tool.execution.rejected");
    expect(types).not.toContain("tool.execution.started");
    expect(types).not.toContain("tool.execution.failed");
    expect(h.events.find((event) => event.type === "tool.execution.rejected")).toMatchObject({
      outcome: "rejected", errorCode: "tool_call_rejected", payload: { toolName: "cancel_order" },
    });
  });

  it("tells the model with the stable result, and the model answers when no line is authored", async () => {
    const h = harness({ output: TOOL_CALL_REJECTED_OUTPUT, isError: true, rejected: true });
    await h.session.start();
    await h.transcript({ text: "please cancel order seven", isFinal: true });

    expect(h.session.history()).toContainEqual({ role: "tool", toolCallId: "tc_1", content: TOOL_CALL_REJECTED_OUTPUT, isError: true });
    expect(h.model.generate).toHaveBeenCalledTimes(2);
    expect(h.model.generate.mock.calls[1]![0].messages.at(-1)).toMatchObject({ role: "tool", content: TOOL_CALL_REJECTED_OUTPUT });
    expect(spoken(h)).toContain("How else can I help?");
  });

  it("speaks the authored line in place of the model's answer", async () => {
    const h = harness({
      output: TOOL_CALL_REJECTED_OUTPUT, isError: true, rejected: true,
      spokenLine: { text: "I can't cancel that yet.", asSystemHint: false, endCallAfterSpoken: false },
    });
    await h.session.start();
    await h.transcript({ text: "please cancel order seven", isFinal: true });

    expect(spoken(h)).toContain("I can't cancel that yet.");
    expect(h.session.history()).toContainEqual({ role: "assistant", content: "I can't cancel that yet." });
    expect(h.execute).not.toHaveBeenCalled();
  });

  it("runs the call as before when nothing rejects it", async () => {
    const h = harness(null);
    await h.session.start();
    await h.transcript({ text: "please cancel order seven", isFinal: true });

    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(spoken(h)).toContain("Let me cancel that for you.");
    expect(h.events.map((event) => event.type)).not.toContain("tool.execution.rejected");
  });
});
