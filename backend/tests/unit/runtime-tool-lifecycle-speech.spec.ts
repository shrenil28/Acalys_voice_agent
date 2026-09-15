import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type {
  RealtimeSession, RuntimeAudioFrame, RuntimeModelRequest, RuntimeModelResponse, RuntimeToolCall,
  RuntimeTranscript, RuntimeVoiceRequest, TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";
import type { RuntimeHttpToolRequest, RuntimeHttpToolResult } from "../../src/modules/runtime/runtime-http-tool-client.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";
import { DEFAULT_TOOL_START_FILLERS, type ResolvedToolMessage } from "../../src/modules/runtime/runtime-tool-messages.js";
import type { ResolvedRuntimeTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import { NO_SHARED_CONTEXT } from "../../src/modules/runtime/tool-call-codecs.js";

/*
 * Speculative model speech and the trusted lane (owner decision, 14 September 2026).
 *
 * While an after-result Tool could still be selected, the model's words may be produced but never
 * played. If the model finishes without selecting it, they play at once. If it selects it, they are
 * discarded, and what the caller hears is the Tool's own lifecycle speech: a start line, delayed
 * lines while the result is pending, and a complete/failed line in place of a model response.
 */

/** A frame that carries the text it was synthesized from, so a test can read what was actually published. */
const frameOf = (text: string): RuntimeAudioFrame => ({ data: new TextEncoder().encode(text), sampleRateHz: 24_000, channels: 1 });
const OK: RuntimeHttpToolResult = { outcome: "ok", statusCode: 200, body: '{"status":"shipped"}', truncated: false };

function snapshot(language: string): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Published", reusableTools: [], files: [],
    tools: [{ type: "endCall", name: "End Call", description: "Hang up when done.", enabled: true }],
    transcriber: { provider: "deepgram", model: "nova", language },
    model: { provider: "openai", model: "model", temperature: 0, systemPrompt: "prompt", firstMessage: "hello", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "voice", name: "Voice" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  };
}

function lookup(messages: ResolvedToolMessage[]): ResolvedRuntimeTool {
  return {
    toolId: "tool_1", versionId: "toolv_1", name: "lookup_order", description: "Look up an order.",
    parameters: { type: "object", properties: {}, additionalProperties: true },
    url: "https://tools.example.com/orders", method: "POST", timeoutMs: 5_000, headers: {},
    staticFields: [], responseVariables: [], aliases: [], encryptedPaths: [], requireStaticEgress: false,
    credential: null, async: false, messages, protocol: "direct", sharedContext: NO_SHARED_CONTEXT, destination: null, signingSecret: null,
  };
}

function message(overrides: Partial<ResolvedToolMessage> & Pick<ResolvedToolMessage, "trigger">): ResolvedToolMessage {
  return {
    option: "custom", variantMode: false, variants: [], content: "", waitForSpoken: false,
    aiGenerated: false, endCallAfterSpoken: false, timingMs: 1_000, conditions: [],
    ...overrides,
  };
}

const SILENT_START = message({ trigger: "request-start", option: "none" });

function harness(options: {
  messages?: ResolvedToolMessage[];
  language?: string;
  send?: (input: RuntimeHttpToolRequest) => Promise<RuntimeHttpToolResult>;
} = {}) {
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  const realtime: RealtimeSession = {
    onParticipantAudio: () => undefined,
    onParticipantSpeechStart: () => undefined,
    onParticipantLeft: () => undefined,
    onError: () => undefined,
    publishAudio: vi.fn(async () => undefined), clearPublishedAudio: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
    awaitPlayout: vi.fn(async () => "played" as const),
  };
  const transcriber: TranscriberSession = {
    onTranscript: (handler) => { transcriptHandler = handler; },
    onSpeechStart: () => undefined,
    onError: () => undefined,
    send: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
  };
  const model = {
    generate: vi.fn(async (_input: RuntimeModelRequest, _signal: AbortSignal): Promise<RuntimeModelResponse> => ({ text: "answer", toolCalls: [] })),
  };
  const voice = { synthesize: vi.fn(async function* (input: RuntimeVoiceRequest, _signal: AbortSignal) { yield frameOf(input.text); }) };
  const version = snapshot(options.language ?? "en-US");
  const send = vi.fn(options.send ?? (async () => OK));
  const tools = buildRuntimeToolSet(version, { tools: [lookup(options.messages ?? [])], client: { send } });
  const session = new RuntimeSession({
    orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "version", snapshot: version, complianceMode: "off",
  }, {
    realtime: { open: vi.fn(async () => realtime) },
    transcriber: { open: vi.fn(async () => transcriber) },
    model, voice,
  }, tools);
  return { session, realtime, model, voice, send, transcript: (value: RuntimeTranscript) => transcriptHandler(value) };
}

type StreamEvent = { type: "text"; text: string } | { type: "tool_call"; call: RuntimeToolCall };

/** Gives the harness a streaming adapter that plays one scripted stream per model request. */
function streaming(h: ReturnType<typeof harness>, ...turns: StreamEvent[][]) {
  const stream = vi.fn();
  for (const events of turns) {
    stream.mockImplementationOnce(async function* () { yield* events; });
  }
  Object.assign(h.model, { stream });
  return stream;
}

/** What reached the call: published audio, in order. Speculative synthesis is not speech. */
const spoken = (h: ReturnType<typeof harness>) =>
  vi.mocked(h.realtime.publishAudio).mock.calls.map(([published]) => new TextDecoder().decode(published.data));
/** What was synthesized, including chunks synthesized ahead and never published. */
const synthesized = (h: ReturnType<typeof harness>) => h.voice.synthesize.mock.calls.map(([input]) => input.text);
const lookupCall: RuntimeToolCall = { callId: "call_1", name: "lookup_order", arguments: "{}" };
const text = (value: string): StreamEvent => ({ type: "text", text: value });
const toolCall = (call: RuntimeToolCall): StreamEvent => ({ type: "tool_call", call });
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

describe("speculative model speech beside an after-result Tool", () => {
  it("streams the turn, and releases the words at once when the Tool is not selected", async () => {
    const h = harness();
    const stream = streaming(h, [text("Your order is on its way and should arrive soon.")]);
    await h.session.start();
    await h.transcript({ text: "where is my order", isFinal: true });

    expect(stream).toHaveBeenCalledOnce();
    expect(h.model.generate).not.toHaveBeenCalled();
    expect(spoken(h)).toEqual(["Your order is on its way and should arrive soon."]);
    expect(h.session.history().at(-1)).toEqual({ role: "assistant", content: "Your order is on its way and should arrive soon." });
  });

  it("publishes nothing while the Tool could still be selected", async () => {
    const h = harness();
    const gate = deferred<void>();
    const stream = vi.fn(async function* () {
      yield { type: "text" as const, text: "Your order is on its way. It left the warehouse this morning. " };
      await gate.promise;
      yield { type: "text" as const, text: "Anything else?" };
    });
    Object.assign(h.model, { stream });
    await h.session.start();
    const turn = h.transcript({ text: "where is my order", isFinal: true });

    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce());
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    // Complete sentences are already being synthesized -- the latency -- and still nothing may enter playout.
    expect(synthesized(h)).toEqual(["Your order is on its way. It left the warehouse this morning."]);
    expect(h.realtime.publishAudio).not.toHaveBeenCalled();

    gate.resolve();
    await turn;
    expect(spoken(h).join(" ")).toContain("Anything else?");
  });

  it("discards the words when the Tool is selected, and speaks the start filler instead", async () => {
    const h = harness();
    streaming(h,
      [text("Your order shipped yesterday, it is already out for delivery. "), toolCall(lookupCall)],
      [text("It shipped on Monday.")],
    );
    await h.session.start();
    await h.transcript({ text: "where is my order", isFinal: true });

    const said = spoken(h);
    expect(said).toHaveLength(2);
    expect(DEFAULT_TOOL_START_FILLERS).toContain(said[0]);
    expect(said[1]).toBe("It shipped on Monday.");
    // Synthesized ahead while the Tool could still be selected, then discarded: never published.
    expect(synthesized(h)).toContain("Your order shipped yesterday, it is already out for delivery.");
    expect(said.join(" ")).not.toContain("shipped yesterday");
    expect(h.send).toHaveBeenCalledOnce();
    // Never heard, so never history: the model answers from the result instead.
    expect(JSON.stringify(h.session.history())).not.toContain("shipped yesterday");
    expect(h.session.history()).toEqual([
      { role: "user", content: "where is my order" },
      { role: "assistant", content: "", toolCalls: [lookupCall] },
      expect.objectContaining({ role: "tool", toolCallId: "call_1" }),
      { role: "assistant", content: "It shipped on Monday." },
    ]);
  });

  it("discards the words beside a selected Tool on a non-streaming adapter too", async () => {
    const h = harness({ messages: [SILENT_START] });
    h.model.generate
      .mockResolvedValueOnce({ text: "It shipped yesterday.", toolCalls: [lookupCall] })
      .mockResolvedValueOnce({ text: "It shipped on Monday.", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "where is my order", isFinal: true });

    expect(spoken(h)).toEqual(["It shipped on Monday."]);
  });

  it("releases the words beside a speech-safe Tool before running it", async () => {
    const h = harness();
    streaming(h, [text("Thanks for calling, goodbye!"), toolCall({ callId: "call_end", name: "endCall", arguments: "{}" })]);
    await h.session.start();
    await h.transcript({ text: "that's all", isFinal: true });

    expect(spoken(h)).toEqual(["Thanks for calling, goodbye!"]);
    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "assistant_ended" });
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe("the Tool's lifecycle speech", () => {
  it("runs a blocking Tool only once its start line has been spoken", async () => {
    const h = harness({ messages: [message({ trigger: "request-start", content: "Let me check that for you.", waitForSpoken: true })] });
    const played = deferred<"played">();
    h.realtime.awaitPlayout = vi.fn().mockImplementationOnce(() => played.promise).mockResolvedValue("played");
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [lookupCall] })
      .mockResolvedValueOnce({ text: "It shipped.", toolCalls: [] });
    await h.session.start();
    const turn = h.transcript({ text: "where is my order", isFinal: true });

    await vi.waitFor(() => expect(h.realtime.awaitPlayout).toHaveBeenCalledOnce());
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(h.send).not.toHaveBeenCalled();

    played.resolve("played");
    await turn;
    expect(h.send).toHaveBeenCalledOnce();
    expect(spoken(h)).toEqual(["Let me check that for you.", "It shipped."]);
    // A lifecycle line is not the model's reply and is not recorded as one.
    expect(JSON.stringify(h.session.history())).not.toContain("Let me check");
  });

  it("runs a non-blocking Tool while its start line is still playing", async () => {
    const h = harness({ messages: [message({ trigger: "request-start", content: "Let me check that for you." })] });
    const played = deferred<"played">();
    h.realtime.awaitPlayout = vi.fn().mockImplementationOnce(() => played.promise).mockResolvedValue("played");
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [lookupCall] })
      .mockResolvedValueOnce({ text: "It shipped.", toolCalls: [] });
    await h.session.start();
    const turn = h.transcript({ text: "where is my order", isFinal: true });

    await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
    // The answer never talks over the start line.
    expect(spoken(h)).toEqual(["Let me check that for you."]);
    played.resolve("played");
    await turn;
    expect(spoken(h)).toEqual(["Let me check that for you.", "It shipped."]);
  });

  it("speaks a configured complete line in place of a model response, and records it", async () => {
    const h = harness({ messages: [SILENT_START, message({ trigger: "request-complete", content: "You're all booked." })] });
    h.model.generate.mockResolvedValueOnce({ text: "Booking now.", toolCalls: [lookupCall] });
    await h.session.start();
    await h.transcript({ text: "book it", isFinal: true });

    expect(h.model.generate).toHaveBeenCalledOnce();
    expect(spoken(h)).toEqual(["You're all booked."]);
    expect(h.session.history().at(-1)).toEqual({ role: "assistant", content: "You're all booked." });
  });

  it("ends the call after a complete line configured to", async () => {
    const h = harness({ messages: [SILENT_START, message({ trigger: "request-complete", content: "Done, goodbye.", endCallAfterSpoken: true })] });
    h.model.generate.mockResolvedValueOnce({ text: "", toolCalls: [lookupCall] });
    await h.session.start();
    await h.transcript({ text: "book it", isFinal: true });

    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "assistant_ended" });
    expect(spoken(h)).toEqual(["Done, goodbye."]);
  });

  it("speaks the failed line when the Tool fails, not the complete line", async () => {
    const h = harness({
      messages: [
        SILENT_START,
        message({ trigger: "request-complete", content: "You're all booked." }),
        message({ trigger: "request-failed", content: "Sorry, the booking system is down." }),
      ],
      send: async () => ({ outcome: "error", reason: "unreachable" }),
    });
    h.model.generate.mockResolvedValueOnce({ text: "", toolCalls: [lookupCall] });
    await h.session.start();
    await h.transcript({ text: "book it", isFinal: true });

    expect(h.model.generate).toHaveBeenCalledOnce();
    expect(spoken(h)).toEqual(["Sorry, the booking system is down."]);
  });

  it("gives an AI-generated line to the model as a hint, and lets the model answer", async () => {
    const h = harness({ messages: [SILENT_START, message({ trigger: "request-complete", content: "Confirm the booking warmly.", aiGenerated: true })] });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [lookupCall] })
      .mockResolvedValueOnce({ text: "Wonderful, you're booked!", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "book it", isFinal: true });

    expect(h.model.generate).toHaveBeenCalledTimes(2);
    expect(h.model.generate.mock.calls[1]![0].messages.at(-1)).toEqual({ role: "user", content: "Confirm the booking warmly." });
    expect(spoken(h)).toEqual(["Wonderful, you're booked!"]);
  });

  it("speaks a delayed line while the result is pending", async () => {
    const result = deferred<RuntimeHttpToolResult>();
    const h = harness({
      messages: [SILENT_START, message({ trigger: "request-response-delayed", timingMs: 10, variants: ["Still checking, one moment."] })],
      send: () => result.promise,
    });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [lookupCall] })
      .mockResolvedValueOnce({ text: "It shipped.", toolCalls: [] });
    await h.session.start();
    const turn = h.transcript({ text: "where is my order", isFinal: true });

    await vi.waitFor(() => expect(spoken(h)).toEqual(["Still checking, one moment."]));
    result.resolve(OK);
    await turn;
    expect(spoken(h)).toEqual(["Still checking, one moment.", "It shipped."]);
  });

  it("suppresses a delayed line when the result arrives first", async () => {
    const h = harness({
      messages: [SILENT_START, message({ trigger: "request-response-delayed", timingMs: 30, variants: ["Still checking."] })],
    });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [lookupCall] })
      .mockResolvedValueOnce({ text: "It shipped.", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "where is my order", isFinal: true });
    await new Promise((resolve) => { setTimeout(resolve, 80); });

    expect(spoken(h)).toEqual(["It shipped."]);
  });

  it("stages delayed lines in order, and never speaks one queued behind a line once the result is in", async () => {
    const result = deferred<RuntimeHttpToolResult>();
    const firstPlayed = deferred<"played">();
    const h = harness({
      messages: [
        SILENT_START,
        message({ trigger: "request-response-delayed", timingMs: 5, variants: ["Still checking."] }),
        message({ trigger: "request-response-delayed", timingMs: 15, variants: ["Nearly there."] }),
      ],
      send: () => result.promise,
    });
    h.realtime.awaitPlayout = vi.fn().mockImplementationOnce(() => firstPlayed.promise).mockResolvedValue("played");
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [lookupCall] })
      .mockResolvedValueOnce({ text: "It shipped.", toolCalls: [] });
    await h.session.start();
    const turn = h.transcript({ text: "where is my order", isFinal: true });

    await vi.waitFor(() => expect(spoken(h)).toEqual(["Still checking."]));
    await new Promise((resolve) => { setTimeout(resolve, 40); });
    // The second line's time has passed, but it waits its turn behind the first.
    expect(spoken(h)).toEqual(["Still checking."]);
    result.resolve(OK);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    // The playing line finishes before the answer; the queued one is never spoken.
    expect(h.model.generate).toHaveBeenCalledOnce();
    firstPlayed.resolve("played");
    await turn;
    expect(spoken(h)).toEqual(["Still checking.", "It shipped."]);
  });

  it("speaks no English filler to a caller in another language", async () => {
    const h = harness({ language: "es-ES" });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [lookupCall] })
      .mockResolvedValueOnce({ text: "Se envió el lunes.", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "dónde está mi pedido", isFinal: true });

    expect(spoken(h)).toEqual(["Se envió el lunes."]);
  });
});
