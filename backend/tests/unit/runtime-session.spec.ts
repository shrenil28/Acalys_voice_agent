import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type { RealtimeSession, RuntimeAudioFrame, RuntimeModelEvent, RuntimeModelRequest, RuntimeModelResponse, RuntimeToolCall, RuntimeTranscript, RuntimeVoiceRequest, TranscriberSession } from "../../src/modules/runtime/runtime-adapters.js";
import { RuntimeSession, type AdmittedAssistantRuntime } from "../../src/modules/runtime/runtime-session.js";
import { randomBytes } from "node:crypto";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { parseKeyring } from "../../src/common/crypto/encryption-keyring.js";
import { TtsCache, type TtsCacheStore } from "../../src/modules/runtime/speech/tts-cache.js";

const frame: RuntimeAudioFrame = { data: new Uint8Array([1]), sampleRateHz: 24_000, channels: 1 };

function snapshot(firstMessageMode: AssistantVersionSnapshot["model"]["firstMessageMode"] = "user-speaks-first"): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Published", reusableTools: [], tools: [], files: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "model", temperature: 0, systemPrompt: "published prompt", firstMessage: "hello", firstMessageMode },
    voice: { provider: "openai", voiceId: "voice", name: "Voice" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  };
}

/** The published snapshot with one enabled endCall Tool. */
function withEndCallSnapshot(): AssistantVersionSnapshot {
  const configured = snapshot();
  configured.tools = [{ type: "endCall", name: "End Call", description: "Hang up when done.", enabled: true }];
  return configured;
}

function harness(version = snapshot(), extra: { admission?: Partial<AdmittedAssistantRuntime>; ttsCache?: TtsCache } = {}) {
  let audioHandler: (value: RuntimeAudioFrame) => void | Promise<void> = () => undefined;
  let speechHandler: () => void | Promise<void> = () => undefined;
  let leftHandler: () => void | Promise<void> = () => undefined;
  let realtimeErrorHandler: (error: Error) => void | Promise<void> = () => undefined;
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  let transcriberSpeechHandler: () => void | Promise<void> = () => undefined;
  let transcriberErrorHandler: (error: Error) => void | Promise<void> = () => undefined;
  const realtime: RealtimeSession = {
    onParticipantAudio: (handler) => { audioHandler = handler; },
    onParticipantSpeechStart: (handler) => { speechHandler = handler; },
    onParticipantLeft: (handler) => { leftHandler = handler; },
    onError: (handler) => { realtimeErrorHandler = handler; },
    publishAudio: vi.fn(async () => undefined), clearPublishedAudio: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
    awaitPlayout: vi.fn(async () => "played" as const),
  };
  const transcriber: TranscriberSession = {
    onTranscript: (handler) => { transcriptHandler = handler; },
    onSpeechStart: (handler) => { transcriberSpeechHandler = handler; },
    onError: (handler) => { transcriberErrorHandler = handler; },
    send: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
  };
  // Typed with the adapter's real signature so assertions can read the request the session
  // built -- the advertised tool list in particular.
  const model = {
    generate: vi.fn(
      async (_input: RuntimeModelRequest, _signal: AbortSignal): Promise<RuntimeModelResponse> => ({
        text: "answer",
        toolCalls: [],
      }),
    ),
  };
  const voice = { synthesize: vi.fn(async function* (_input: RuntimeVoiceRequest, _signal: AbortSignal) { yield frame; }) };
  const realtimeAdapter = { open: vi.fn(async (_input: { sessionId: string; callId: string }, _signal: AbortSignal) => realtime) };
  const transcriberAdapter = { open: vi.fn(async (_input: { sessionId: string; model: string; language: string }, _signal: AbortSignal) => transcriber) };
  const session = new RuntimeSession({ orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "version", snapshot: version, ...extra.admission }, {
    realtime: realtimeAdapter, transcriber: transcriberAdapter, model, voice,
    ...(extra.ttsCache ? { ttsCache: extra.ttsCache } : {}),
  });
  return {
    session, realtime, transcriber, model, voice, realtimeAdapter, transcriberAdapter,
    audio: (value = frame) => audioHandler(value), speech: () => speechHandler(), left: () => leftHandler(),
    realtimeError: (error: Error) => realtimeErrorHandler(error),
    transcriberSpeech: () => transcriberSpeechHandler(),
    transcriberError: (error: Error) => transcriberErrorHandler(error),
    transcript: (value: RuntimeTranscript) => transcriptHandler(value),
  };
}

describe("RuntimeSession", () => {
  it("drives a final transcript through the model and voice using the admitted published snapshot", async () => {
    const h = harness();
    await h.session.start();
    await h.audio();
    await h.transcript({ text: " question ", isFinal: true });
    expect(h.transcriber.send).toHaveBeenCalledWith(frame);
    expect(h.model.generate).toHaveBeenCalledWith(expect.objectContaining({ systemPrompt: "published prompt", messages: [{ role: "user", content: "question" }] }), expect.any(AbortSignal));
    expect(h.voice.synthesize).toHaveBeenCalledWith(expect.objectContaining({ text: "answer", voiceId: "voice" }), expect.any(AbortSignal));
    expect(h.realtime.publishAudio).toHaveBeenCalledWith(frame, expect.any(AbortSignal));
    expect(h.session.history()).toEqual([{ role: "user", content: "question" }, { role: "assistant", content: "answer" }]);
  });

  it("ignores interim transcripts", async () => {
    const h = harness();
    await h.session.start();
    await h.transcript({ text: "partial", isFinal: false });
    expect(h.model.generate).not.toHaveBeenCalled();
  });

  it("speaks the configured published first message without asking the model", async () => {
    const h = harness(snapshot("assistant-speaks-first"));
    await h.session.start();
    expect(h.model.generate).not.toHaveBeenCalled();
    expect(h.voice.synthesize).toHaveBeenCalledWith(expect.objectContaining({ text: "hello" }), expect.any(AbortSignal));
    expect(h.session.history()).toEqual([{ role: "assistant", content: "hello" }]);
  });

  it("barge-in aborts active output and clears realtime buffered audio", async () => {
    let release!: () => void;
    let synthesis = 0;
    const h = harness();
    h.voice.synthesize.mockImplementation(async function* (_input: RuntimeVoiceRequest, signal: AbortSignal) {
      synthesis += 1;
      yield frame;
      if (synthesis > 1) return;
      await new Promise<void>((resolve) => { release = resolve; });
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      yield frame;
    });
    await h.session.start();
    const first = h.transcript({ text: "first", isFinal: true });
    await vi.waitFor(() => expect(h.realtime.publishAudio).toHaveBeenCalledTimes(1));
    const second = h.transcript({ text: "interrupt", isFinal: true });
    expect(h.realtime.clearPublishedAudio).toHaveBeenCalledTimes(1);
    release();
    await Promise.resolve(first).catch(() => undefined);
    await second;
    expect(h.session.history().filter((message) => message.role === "assistant")).toEqual([{ role: "assistant", content: "answer" }]);
  });

  describe("barge-in truth: history holds only what the caller heard", () => {
    // Each sentence is past the default 30-character chunk minimum, so each is its own chunk.
    const HEARD_FIRST = "Your order shipped out yesterday afternoon.";
    const REPLY = `${HEARD_FIRST} It should arrive by Friday morning.`;

    it("commits every segment of a reply that played in full", async () => {
      const h = harness();
      h.model.generate.mockResolvedValueOnce({ text: REPLY, toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "where is my order", isFinal: true });

      expect(h.voice.synthesize).toHaveBeenCalledTimes(2);
      expect(h.realtime.awaitPlayout).toHaveBeenCalledTimes(2);
      expect(h.session.history().filter((message) => message.role === "assistant")).toEqual([{ role: "assistant", content: REPLY }]);
    });

    it("commits only the segments that played when a barge-in clears the rest", async () => {
      const h = harness();
      h.model.generate.mockResolvedValueOnce({ text: REPLY, toolCalls: [] });
      let releaseSecond!: (outcome: "played" | "cleared") => void;
      h.realtime.awaitPlayout = vi.fn()
        .mockResolvedValueOnce("played")
        .mockImplementationOnce(() => new Promise((resolve) => { releaseSecond = resolve; }))
        .mockResolvedValue("played");
      await h.session.start();
      const turn = h.transcript({ text: "where is my order", isFinal: true });

      await vi.waitFor(() => expect(h.realtime.awaitPlayout).toHaveBeenCalledTimes(2));
      // The caller starts talking while the second sentence is still queued; the clear discards it.
      await h.transcript({ text: "wait", isFinal: false });
      expect(h.realtime.clearPublishedAudio).toHaveBeenCalled();
      releaseSecond("cleared");
      await turn;

      expect(h.session.history().filter((message) => message.role === "assistant"))
        .toEqual([{ role: "assistant", content: HEARD_FIRST }]);

      // The next model turn sees exactly what the caller heard, never the discarded sentence.
      await h.transcript({ text: "okay thanks", isFinal: true });
      const next = h.model.generate.mock.calls.at(-1)![0].messages;
      expect(next).toContainEqual({ role: "assistant", content: HEARD_FIRST });
      expect(JSON.stringify(next)).not.toContain("Friday");
    });

    it("commits nothing when the first segment never played", async () => {
      const h = harness();
      h.model.generate.mockResolvedValueOnce({ text: REPLY, toolCalls: [] });
      h.realtime.awaitPlayout = vi.fn().mockResolvedValue("cleared");
      await h.session.start();
      await h.transcript({ text: "where is my order", isFinal: true });

      // The second chunk may already be synthesized ahead, but nothing after the cleared one is published.
      expect(h.realtime.publishAudio).toHaveBeenCalledTimes(1);
      expect(h.session.history().filter((message) => message.role === "assistant")).toEqual([]);
    });

    it("keeps the heard segments when the voice fails after they played, without retrying in another voice", async () => {
      const h = harness();
      h.model.generate.mockResolvedValueOnce({ text: REPLY, toolCalls: [] });
      let synthesis = 0;
      h.voice.synthesize.mockImplementation(async function* () {
        synthesis += 1;
        if (synthesis > 1) throw new Error("voice provider unavailable");
        yield frame;
      });
      await h.session.start();
      await h.transcript({ text: "where is my order", isFinal: true });

      // Audio already played, so recovery is refused and the reply is not restarted.
      expect(h.voice.synthesize).toHaveBeenCalledTimes(2);
      expect(h.session.history().filter((message) => message.role === "assistant"))
        .toEqual([{ role: "assistant", content: HEARD_FIRST }]);
    });
  });

  describe("speaking from the model stream (the realtime tool/speech invariant)", () => {
    // Past the default 30-character chunk minimum, so the first sentence is a chunk on its own.
    const FIRST = "Your order shipped out yesterday afternoon.";
    const SECOND = "It should arrive by Friday morning.";

    /** A streaming model double: yields the first sentence, waits to be released, then the rest. */
    function streamingModel(h: ReturnType<typeof harness>, rest: RuntimeModelEvent[] = [{ type: "text", text: ` ${SECOND}` }]) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      const stream = vi.fn(async function* (_input: RuntimeModelRequest, signal: AbortSignal): AsyncIterable<RuntimeModelEvent> {
        yield { type: "text", text: `${FIRST} ` };
        await Promise.race([released, new Promise<void>((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }); })]);
        if (signal.aborted) throw new DOMException("aborted", "AbortError");
        for (const event of rest) yield event;
      });
      Object.assign(h.model, { stream });
      return { stream, release };
    }

    it("publishes the first sentence's audio before the model has finished", async () => {
      const h = harness();
      const model = streamingModel(h);
      await h.session.start();
      const turn = h.transcript({ text: "where is my order", isFinal: true });

      // Time to first audio: speech starts while the model is still producing the reply.
      await vi.waitFor(() => expect(h.realtime.publishAudio).toHaveBeenCalled());
      expect(h.voice.synthesize).toHaveBeenCalledWith(expect.objectContaining({ text: FIRST }), expect.any(AbortSignal));
      model.release();
      await turn;

      expect(h.model.generate).not.toHaveBeenCalled();
      expect(h.session.history().filter((message) => message.role === "assistant"))
        .toEqual([{ role: "assistant", content: `${FIRST} ${SECOND}` }]);
    });

    it("commits only the sentences that played when the caller barges in mid-stream", async () => {
      const h = harness();
      streamingModel(h);
      await h.session.start();
      const turn = h.transcript({ text: "where is my order", isFinal: true });

      await vi.waitFor(() => expect(h.realtime.awaitPlayout).toHaveBeenCalledTimes(1));
      await h.transcript({ text: "wait", isFinal: false });
      await turn;

      // The model was cut off mid-reply; the second sentence was never generated into speech.
      expect(h.voice.synthesize).toHaveBeenCalledTimes(1);
      expect(h.session.history().filter((message) => message.role === "assistant"))
        .toEqual([{ role: "assistant", content: FIRST }]);
    });

    it("speaks a farewell beside endCall before the Tool runs, since endCall is a speech-safe preamble", async () => {
      const h = harness(withEndCallSnapshot());
      const model = streamingModel(h, [{ type: "tool_call", call: { callId: "call_1", name: "endCall", arguments: "{}" } }]);
      await h.session.start();
      const turn = h.transcript({ text: "that's all, bye", isFinal: true });

      await vi.waitFor(() => expect(h.realtime.publishAudio).toHaveBeenCalled());
      model.release();
      await turn;

      expect(h.session.history()).toEqual([
        { role: "user", content: "that's all, bye" },
        // Heard before the Tool ran, so recorded ahead of the calls.
        { role: "assistant", content: FIRST },
        { role: "assistant", content: "", toolCalls: [{ callId: "call_1", name: "endCall", arguments: "{}" }] },
        { role: "tool", toolCallId: "call_1", content: "The call is ending." },
      ]);
      expect(h.voice.synthesize).toHaveBeenCalledTimes(1);
      expect(h.realtime.close).toHaveBeenCalled();
    });
  });

  /**
   * M3C's canonical pre-speech contract: the chunker decides boundaries from the voice's chunk plan,
   * the voice receives each chunk's formatted rendering, and history commits the chunk's own text.
   */
  describe("the pre-speech layer: chunk plan, format plan and <flush />", () => {
    type ChunkPlanSetting = NonNullable<AssistantVersionSnapshot["voice"]["chunkPlan"]>;
    const withChunkPlan = (chunkPlan: ChunkPlanSetting): AssistantVersionSnapshot => {
      const configured = snapshot();
      configured.voice = { ...configured.voice, chunkPlan };
      return configured;
    };
    const spoken = (h: ReturnType<typeof harness>) =>
      h.voice.synthesize.mock.calls.map((call) => (call[0] as RuntimeVoiceRequest).text);
    const assistantHistory = (h: ReturnType<typeof harness>) =>
      h.session.history().filter((message) => message.role === "assistant").map((message) => message.content);

    it("sends the voice the formatted rendering and commits the model's own words", async () => {
      const h = harness();
      h.model.generate.mockResolvedValueOnce({ text: "Your total comes to $42.50 for this month.", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "what do I owe", isFinal: true });

      expect(spoken(h)).toEqual(["Your total comes to forty two dollars and fifty cents for this month."]);
      // History is conversation context for the model: the truth it said, not a voice rendering.
      expect(assistantHistory(h)).toEqual(["Your total comes to $42.50 for this month."]);
    });

    it("cuts at the voice's own minimum instead of the default", async () => {
      const h = harness(withChunkPlan({ minCharacters: 5 }));
      h.model.generate.mockResolvedValueOnce({ text: "Hi there. All set now.", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "status", isFinal: true });

      expect(spoken(h)).toEqual(["Hi there.", "All set now."]);
      expect(assistantHistory(h)).toEqual(["Hi there. All set now."]);
    });

    it("forces a boundary at <flush /> and never lets the tag reach the voice or history", async () => {
      const h = harness();
      h.model.generate.mockResolvedValueOnce({ text: "One moment.<flush /> I am pulling up your account details now.", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "check my account", isFinal: true });

      expect(spoken(h)).toEqual(["One moment.", "I am pulling up your account details now."]);
      expect(assistantHistory(h)).toEqual(["One moment. I am pulling up your account details now."]);
    });

    it("neither speaks nor commits a chunk that renders to nothing", async () => {
      const h = harness();
      h.model.generate.mockResolvedValueOnce({ text: "<prosody rate=\"x-fast\"></prosody>", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "hello", isFinal: true });

      expect(h.voice.synthesize).not.toHaveBeenCalled();
      expect(assistantHistory(h)).toEqual([]);
    });

    it("keeps a reply whole with chunking disabled, and still never forwards markup to the voice", async () => {
      const h = harness(withChunkPlan({ enabled: false }));
      h.model.generate.mockResolvedValueOnce({ text: "One moment.<flush /> Your total is $5 today.", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "total", isFinal: true });

      // One chunk, and no formatting (Vapi: formatting is off without chunking) -- only markup is stripped.
      expect(spoken(h)).toEqual(["One moment. Your total is $5 today."]);
    });

    it("sends text unformatted when the format plan is disabled", async () => {
      const h = harness(withChunkPlan({ formatPlan: { enabled: false } }));
      h.model.generate.mockResolvedValueOnce({ text: "Your total comes to $42.50 for this month.", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "what do I owe", isFinal: true });

      expect(spoken(h)).toEqual(["Your total comes to $42.50 for this month."]);
    });
  });

  /**
   * M3C2: the production TTS cache in front of synthesis. A hit is published and confirmed like live
   * audio; only a chunk synthesized to completion is written; every refusal reason keeps it off.
   */
  describe("the TTS cache", () => {
    const REPLY = "Your order shipped out yesterday afternoon.";
    function cacheWithMemory() {
      const entries = new Map<string, string>();
      const store: TtsCacheStore = {
        get: vi.fn(async (key: string) => entries.get(key) ?? null),
        set: vi.fn(async (key: string, value: string) => { entries.set(key, value); }),
      };
      const crypto = EncryptionService.withKeyring(parseKeyring({ masterKeyBase64: randomBytes(32).toString("base64") }));
      return { store, entries, cache: new TtsCache(store, crypto, { ttlSeconds: 600, maxEntryBytes: 1_048_576, readBudgetMs: 200 }) };
    }
    const allowed = { complianceMode: "off" as const };
    async function sayTwice(h: ReturnType<typeof harness>) {
      h.model.generate.mockResolvedValue({ text: REPLY, toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "where is my order", isFinal: true });
      await vi.waitFor(() => undefined);
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      await h.transcript({ text: "say that again", isFinal: true });
    }

    it("serves an identical chunk from the cache on the next reply, and still commits it only once heard", async () => {
      const { cache, store } = cacheWithMemory();
      const h = harness(snapshot(), { admission: allowed, ttsCache: cache });
      await sayTwice(h);

      expect(store.set).toHaveBeenCalledTimes(1);
      expect(h.voice.synthesize).toHaveBeenCalledTimes(1);
      expect(h.realtime.publishAudio).toHaveBeenCalledTimes(2);
      expect(h.realtime.awaitPlayout).toHaveBeenCalledTimes(2);
      expect(h.session.history().filter((message) => message.role === "assistant").map((message) => message.content))
        .toEqual([REPLY, REPLY]);
    });

    it.each([
      ["the voice turns caching off", () => {
        const configured = snapshot();
        configured.voice = { ...configured.voice, cachingEnabled: false };
        return { version: configured, admission: allowed };
      }],
      ["the organization is under HIPAA", () => ({ version: snapshot(), admission: { complianceMode: "hipaa" as const } })],
      ["the compliance mode was never frozen", () => ({ version: snapshot(), admission: {} })],
      ["the member is in privacy mode", () => {
        const configured = snapshot();
        configured.advanced = { ...configured.advanced, privacyMode: true };
        return { version: configured, admission: allowed };
      }],
    ])("never reads or writes the cache when %s", async (_name, setup) => {
      const { cache, store } = cacheWithMemory();
      const { version, admission } = setup();
      const h = harness(version, { admission, ttsCache: cache });
      await sayTwice(h);

      expect(store.get).not.toHaveBeenCalled();
      expect(store.set).not.toHaveBeenCalled();
      expect(h.voice.synthesize).toHaveBeenCalledTimes(2);
    });

    it("never writes a chunk whose synthesis was cut off by a barge-in", async () => {
      const { cache, store } = cacheWithMemory();
      const h = harness(snapshot(), { admission: allowed, ttsCache: cache });
      h.model.generate.mockResolvedValueOnce({ text: REPLY, toolCalls: [] });
      let release!: () => void;
      h.voice.synthesize.mockImplementation(async function* (_input: RuntimeVoiceRequest, signal: AbortSignal) {
        yield frame;
        await new Promise<void>((resolve) => { release = resolve; });
        if (signal.aborted) throw new DOMException("aborted", "AbortError");
        yield frame;
      });
      await h.session.start();
      const turn = h.transcript({ text: "where is my order", isFinal: true });
      await vi.waitFor(() => expect(h.realtime.publishAudio).toHaveBeenCalled());
      await h.transcript({ text: "wait", isFinal: false });
      release();
      await turn;

      expect(store.set).not.toHaveBeenCalled();
    });

    it("falls through to live synthesis when the cache cannot be read", async () => {
      const crypto = EncryptionService.withKeyring(parseKeyring({ masterKeyBase64: randomBytes(32).toString("base64") }));
      const broken: TtsCacheStore = { get: async () => { throw new Error("redis down"); }, set: async () => { throw new Error("redis down"); } };
      const h = harness(snapshot(), {
        admission: allowed,
        ttsCache: new TtsCache(broken, crypto, { ttlSeconds: 600, maxEntryBytes: 1_048_576, readBudgetMs: 200 }),
      });
      h.model.generate.mockResolvedValueOnce({ text: REPLY, toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "where is my order", isFinal: true });

      expect(h.voice.synthesize).toHaveBeenCalledTimes(1);
      expect(h.session.history().filter((message) => message.role === "assistant").map((message) => message.content)).toEqual([REPLY]);
    });
  });

  it("closes both provider sessions when the participant leaves", async () => {
    const h = harness();
    await h.session.start();
    await h.left();
    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "participant_left" });
    expect(h.transcriber.close).toHaveBeenCalledOnce();
    expect(h.realtime.close).toHaveBeenCalledOnce();
  });

  it("uses speech start and interim text for immediate barge-in without creating phantom turns", async () => {
    let release!: () => void;
    const h = harness(snapshot("assistant-speaks-first"));
    h.voice.synthesize.mockImplementation(async function* (_input: RuntimeVoiceRequest, signal: AbortSignal) {
      yield frame;
      await new Promise<void>((resolve) => { release = resolve; });
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
    });
    const starting = h.session.start();
    await vi.waitFor(() => expect(h.realtime.publishAudio).toHaveBeenCalledOnce());
    await h.speech();
    await h.transcript({ text: "still speaking", isFinal: false });
    expect(h.realtime.clearPublishedAudio).toHaveBeenCalledOnce();
    expect(h.model.generate).not.toHaveBeenCalled();
    release();
    await starting;
    expect(h.session.history()).toEqual([]);
  });

  it("drops a stale model result when its adapter resolves after barge-in abort", async () => {
    let resolveModel!: (response: { text: string; toolCalls: RuntimeToolCall[] }) => void;
    const h = harness();
    h.model.generate.mockImplementation(() => new Promise((resolve) => { resolveModel = resolve; }));
    await h.session.start();
    const turn = h.transcript({ text: "first", isFinal: true });
    await vi.waitFor(() => expect(h.model.generate).toHaveBeenCalledOnce());
    await h.transcript({ text: "partial interruption", isFinal: false });
    resolveModel({ text: "stale answer", toolCalls: [] });
    await turn;
    expect(h.voice.synthesize).not.toHaveBeenCalled();
    expect(h.session.history()).toEqual([{ role: "user", content: "first" }]);
  });

  it("treats the abort signal as authoritative when a cancelled model rejects generically", async () => {
    let rejectModel!: (error: Error) => void;
    const h = harness();
    h.model.generate.mockImplementation(() => new Promise((_resolve, reject) => { rejectModel = reject; }));
    await h.session.start();
    const turn = h.transcript({ text: "first", isFinal: true });
    await vi.waitFor(() => expect(h.model.generate).toHaveBeenCalledOnce());
    await h.speech();
    rejectModel(new Error("provider cancellation wrapper"));
    await expect(turn).resolves.toBeUndefined();
    expect(h.realtime.close).not.toHaveBeenCalled();
    await h.session.stop();
  });

  it("closes a successfully opened adapter when its peer fails during startup", async () => {
    const h = harness();
    const failure = new Error("transcriber unavailable");
    h.transcriberAdapter.open.mockRejectedValueOnce(failure);
    await expect(h.session.start()).rejects.toThrow("transcriber unavailable");
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "failed", error: failure });
    expect(h.realtime.close).toHaveBeenCalledOnce();
  });

  it("aborts an in-progress startup and closes resources when stopped", async () => {
    const h = harness();
    h.transcriberAdapter.open.mockImplementationOnce(async (_input, signal) => new Promise<TranscriberSession>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }));
    const starting = h.session.start();
    await vi.waitFor(() => expect(h.realtimeAdapter.open).toHaveBeenCalledOnce());
    await h.session.stop();
    await starting;
    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "stopped" });
    expect(h.realtime.close).toHaveBeenCalledOnce();
  });

  it("contains realtime buffer-clear failures after authoritative local interruption", async () => {
    let release!: () => void;
    const h = harness(snapshot("assistant-speaks-first"));
    h.realtime.clearPublishedAudio = vi.fn(async () => { throw new Error("provider clear failed"); });
    h.voice.synthesize.mockImplementation(async function* (_input: RuntimeVoiceRequest, signal: AbortSignal) {
      yield frame;
      await new Promise<void>((resolve) => { release = resolve; });
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
    });
    const starting = h.session.start();
    await vi.waitFor(() => expect(h.realtime.publishAudio).toHaveBeenCalledOnce());
    await expect(h.speech()).resolves.toBeUndefined();
    release();
    await starting;
    await h.session.stop();
    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "stopped" });
  });

  it("fails and cleans up when streaming participant audio into transcription fails", async () => {
    const h = harness();
    const failure = new Error("transcriber socket closed");
    h.transcriber.send = vi.fn(async () => { throw failure; });
    await h.session.start();
    await h.audio();
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "failed", error: failure });
    expect(h.transcriber.close).toHaveBeenCalledOnce();
    expect(h.realtime.close).toHaveBeenCalledOnce();
  });

  it("fails and cleans up when a provider background stream terminates", async () => {
    const h = harness();
    const failure = new Error("transcriber receive loop failed");
    await h.session.start();
    await h.transcriberError(failure);
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "failed", error: failure });
    expect(h.transcriber.close).toHaveBeenCalledOnce();
    expect(h.realtime.close).toHaveBeenCalledOnce();
  });

  it("turns model failure into one terminal session outcome without rejecting the provider callback", async () => {
    const h = harness();
    const failure = new Error("model unavailable");
    h.model.generate.mockRejectedValueOnce(failure);
    await h.session.start();
    await expect(h.transcript({ text: "question", isFinal: true })).resolves.toBeUndefined();
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "failed", error: failure });
    expect(h.realtime.close).toHaveBeenCalledOnce();
  });

  it("fails closed on an empty model response instead of leaving a silent active turn", async () => {
    const h = harness();
    h.model.generate.mockResolvedValueOnce({ text: "   ", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "question", isFinal: true });
    await expect(h.session.waitForEnd()).resolves.toMatchObject({
      reason: "failed",
      error: expect.objectContaining({ message: "Model returned an empty response for an executable turn." }),
    });
    expect(h.voice.synthesize).not.toHaveBeenCalled();
  });

  it("fails closed when voice synthesis emits no playable audio", async () => {
    const h = harness();
    h.voice.synthesize.mockImplementationOnce(async function* () {
      for (const item of [] as RuntimeAudioFrame[]) yield item;
    });
    await h.session.start();
    await h.transcript({ text: "question", isFinal: true });
    await expect(h.session.waitForEnd()).resolves.toMatchObject({
      reason: "failed",
      error: expect.objectContaining({ message: "Voice adapter completed without emitting audio." }),
    });
    expect(h.session.history()).toEqual([{ role: "user", content: "question" }]);
  });

  it("rejects malformed provider audio before it reaches the realtime room", async () => {
    const h = harness();
    h.voice.synthesize.mockImplementationOnce(async function* () {
      yield { data: new Uint8Array(), sampleRateHz: 24_000, channels: 1 };
    });
    await h.session.start();
    await h.transcript({ text: "question", isFinal: true });
    await expect(h.session.waitForEnd()).resolves.toMatchObject({
      reason: "failed",
      error: expect.objectContaining({ message: "Voice adapter emitted an invalid runtime audio frame." }),
    });
    expect(h.realtime.publishAudio).not.toHaveBeenCalled();
  });

  it("enforces the admitted maximum duration and cleans up exactly once under terminal races", async () => {
    vi.useFakeTimers();
    try {
      const configured = snapshot();
      configured.advanced.maxDurationSeconds = 1;
      configured.advanced.silenceTimeoutSeconds = 60;
      const h = harness(configured);
      await h.session.start();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "max_duration" });
      await Promise.all([h.session.stop(), h.left()]);
      expect(h.transcriber.close).toHaveBeenCalledOnce();
      expect(h.realtime.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  /* ---- tool execution ---------------------------------------------------- */

  /** A snapshot carrying one enabled endCall tool, which is what the runtime can execute. */
  function withEndCall(): AssistantVersionSnapshot {
    const configured = snapshot();
    configured.tools = [{ type: "endCall", name: "End Call", description: "Hang up when done.", enabled: true }];
    return configured;
  }

  const call = (name: string, callId = "call_1"): RuntimeToolCall => ({ callId, name, arguments: "{}" });

  it("advertises only enabled tools it can execute", async () => {
    const configured = snapshot();
    configured.tools = [
      { type: "endCall", name: "End Call", description: "Hang up.", enabled: true },
      // Disabled: the customer turned it off, so the model must never see it.
      { type: "endCall", name: "Disabled", description: "", enabled: false, functionName: "hang_up" },
      // No runtime path exists for these, and advertising one would let the model promise
      // the caller something that silently never happens.
      { type: "transferCall", name: "Transfer", description: "", enabled: true, destNumber: "+15550100" },
    ];
    const h = harness(configured);
    await h.session.start();
    await h.transcript({ text: "hello", isFinal: true });

    const advertised = h.model.generate.mock.calls[0]![0].tools ?? [];
    expect(advertised.map((tool) => tool.name)).toEqual(["endCall"]);
  });

  it("runs a tool the model asked for and lets it answer with the result", async () => {
    const h = harness(withEndCall());
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [call("does_not_exist")] })
      .mockResolvedValueOnce({ text: "Sorry, I cannot do that.", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "do something", isFinal: true });

    // The second call must SEE the tool result, or the loop is pointless.
    const second = h.model.generate.mock.calls[1]![0].messages;
    expect(second).toEqual([
      { role: "user", content: "do something" },
      { role: "assistant", content: "", toolCalls: [call("does_not_exist")] },
      { role: "tool", toolCallId: "call_1", content: 'Unknown tool "does_not_exist".', isError: true },
    ]);
    expect(h.voice.synthesize).toHaveBeenCalledWith(expect.objectContaining({ text: "Sorry, I cannot do that." }), expect.any(AbortSignal));
  });

  /**
   * A hallucinated tool name must not end the call. It is a model mistake, reported back so
   * the model can correct itself out loud, exactly like any other bad tool result.
   */
  it("survives a tool name that was never advertised", async () => {
    const h = harness(withEndCall());
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [call("charge_card")] })
      .mockResolvedValueOnce({ text: "I cannot do that.", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "charge me", isFinal: true });

    expect(h.realtime.close).not.toHaveBeenCalled();
    expect(h.session.history().at(-1)).toEqual({ role: "assistant", content: "I cannot do that." });
  });

  describe("barge-in truth in a tool turn: the words beside a tool call join history only once heard", () => {
    const HOLDING = "Let me look that up for you now.";
    const ANSWER = "Sorry, I cannot do that.";

    it("records the tool calls at once and the holding line only after it played, after the tool result", async () => {
      const h = harness(withEndCall());
      h.model.generate
        .mockResolvedValueOnce({ text: HOLDING, toolCalls: [call("does_not_exist")] })
        .mockResolvedValueOnce({ text: ANSWER, toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "look it up", isFinal: true });

      expect(h.session.history()).toEqual([
        { role: "user", content: "look it up" },
        // The calls are durable at once, without words nobody had heard yet.
        { role: "assistant", content: "", toolCalls: [call("does_not_exist")] },
        { role: "tool", toolCallId: "call_1", content: 'Unknown tool "does_not_exist".', isError: true },
        // Spoken, and confirmed played, after the tool ran.
        { role: "assistant", content: HOLDING },
        { role: "assistant", content: ANSWER },
      ]);
      // The follow-up model call sees the holding line the caller heard.
      expect(h.model.generate.mock.calls[1]![0].messages.at(-1)).toEqual({ role: "assistant", content: HOLDING });
    });

    it("never records the words beside a tool call when a barge-in clears them", async () => {
      const h = harness(withEndCall());
      h.model.generate
        .mockResolvedValueOnce({ text: HOLDING, toolCalls: [call("does_not_exist")] })
        .mockResolvedValueOnce({ text: ANSWER, toolCalls: [] });
      let releaseHolding!: (outcome: "played" | "cleared") => void;
      h.realtime.awaitPlayout = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { releaseHolding = resolve; }))
        .mockResolvedValue("played");
      await h.session.start();
      const turn = h.transcript({ text: "look it up", isFinal: true });

      await vi.waitFor(() => expect(h.realtime.awaitPlayout).toHaveBeenCalledTimes(1));
      await h.transcript({ text: "never mind", isFinal: false });
      releaseHolding("cleared");
      await turn;

      const history = h.session.history();
      expect(history).toContainEqual({ role: "assistant", content: "", toolCalls: [call("does_not_exist")] });
      expect(JSON.stringify(history)).not.toContain(HOLDING);
      // The caller withdrew the question, so the follow-up answer was never generated either.
      expect(JSON.stringify(history)).not.toContain(ANSWER);
    });
  });

  it("speaks the farewell before ending on endCall", async () => {
    const h = harness(withEndCall());
    h.model.generate.mockResolvedValueOnce({ text: "Goodbye!", toolCalls: [call("endCall")] });
    await h.session.start();
    await h.transcript({ text: "that's all", isFinal: true });

    // Ending first would cut the caller off mid-word.
    expect(h.voice.synthesize).toHaveBeenCalledWith(expect.objectContaining({ text: "Goodbye!" }), expect.any(AbortSignal));
    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "assistant_ended" });
  });

  it("ends on endCall even when the model says nothing alongside it", async () => {
    const h = harness(withEndCall());
    h.model.generate.mockResolvedValueOnce({ text: "", toolCalls: [call("endCall")] });
    await h.session.start();
    await h.transcript({ text: "bye", isFinal: true });

    expect(h.voice.synthesize).not.toHaveBeenCalled();
    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "assistant_ended" });
  });

  /**
   * A model that answers every tool result with another tool call would hold the turn open
   * forever, burning provider spend while the caller hears nothing at all.
   */
  it("stops a model that will not stop calling tools", async () => {
    const h = harness(withEndCall());
    h.model.generate.mockResolvedValue({ text: "", toolCalls: [call("does_not_exist")] });
    await h.session.start();
    await h.transcript({ text: "loop forever", isFinal: true });

    const end = await h.session.waitForEnd();
    expect(end.reason).toBe("failed");
    expect(end.error?.message).toContain("tool-call limit");
    // Bounded, not merely eventually-terminated.
    expect(h.model.generate.mock.calls.length).toBeLessThanOrEqual(9);
  });

  /**
   * Barge-in has to keep working for the WHOLE turn, not just until the assistant first
   * speaks. A tool turn says a holding line ("let me check that"), then goes back to the
   * model -- and a caller who interrupts during that second leg must not be talked over.
   */
  it("still honours barge-in after the assistant has already spoken a holding line", async () => {
    const h = harness(withEndCall());
    let release!: (response: { text: string; toolCalls: RuntimeToolCall[] }) => void;
    h.model.generate
      .mockResolvedValueOnce({ text: "Let me check that.", toolCalls: [call("does_not_exist")] })
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await h.session.start();
    const turn = h.transcript({ text: "look it up", isFinal: true });

    await vi.waitFor(() => expect(h.voice.synthesize).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.model.generate).toHaveBeenCalledTimes(2));

    await h.transcript({ text: "never mind", isFinal: false });
    release({ text: "Here is the answer.", toolCalls: [] });
    await turn;

    // Only the holding line. The answer belonged to a question the caller withdrew.
    expect(h.voice.synthesize).toHaveBeenCalledTimes(1);
  });

  it("abandons a tool turn when the caller barges in", async () => {
    const h = harness(withEndCall());
    let release!: (response: { text: string; toolCalls: RuntimeToolCall[] }) => void;
    h.model.generate.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await h.session.start();
    const turn = h.transcript({ text: "start", isFinal: true });
    await vi.waitFor(() => expect(h.model.generate).toHaveBeenCalledOnce());

    await h.transcript({ text: "actually wait", isFinal: false });
    release({ text: "Goodbye!", toolCalls: [call("endCall")] });
    await turn;

    // The caller interrupted, so neither the farewell nor the hang-up may happen.
    expect(h.voice.synthesize).not.toHaveBeenCalled();
    expect(h.realtime.close).not.toHaveBeenCalled();
  });

  it("ends an otherwise idle session at the admitted silence timeout", async () => {
    vi.useFakeTimers();
    try {
      const configured = snapshot();
      configured.advanced.silenceTimeoutSeconds = 1;
      const h = harness(configured);
      await h.session.start();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "silence_timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * A live WebRTC microphone track publishes frames continuously -- silence included -- so a
   * silence deadline reset by raw audio is reset every few milliseconds for the whole call.
   * That made `silenceTimeoutSeconds` inert in the only case it exists for: a caller who
   * stops talking but leaves the tab open, holding the room and provider spend until the max
   * duration. The deadline is driven by SPEECH, not by frames arriving.
   */
  it("ends a session whose caller stops speaking while their microphone keeps publishing", async () => {
    vi.useFakeTimers();
    try {
      const configured = snapshot();
      configured.advanced.silenceTimeoutSeconds = 1;
      const h = harness(configured);
      await h.session.start();

      // Ten frames across the whole window, as an open microphone delivers.
      for (let elapsed = 0; elapsed < 1_000; elapsed += 100) {
        await h.audio();
        await vi.advanceTimersByTimeAsync(100);
      }
      await vi.advanceTimersByTimeAsync(50);

      await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "silence_timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets the silence deadline when the caller actually speaks", async () => {
    vi.useFakeTimers();
    try {
      const configured = snapshot();
      configured.advanced.silenceTimeoutSeconds = 1;
      const h = harness(configured);
      await h.session.start();
      await vi.advanceTimersByTimeAsync(900);
      await h.speech();
      await vi.advanceTimersByTimeAsync(200);
      expect(h.realtime.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(900);
      await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "silence_timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets the silence deadline on a final transcript", async () => {
    vi.useFakeTimers();
    try {
      const configured = snapshot();
      configured.advanced.silenceTimeoutSeconds = 1;
      const h = harness(configured);
      await h.session.start();
      await vi.advanceTimersByTimeAsync(900);
      await h.transcript({ text: "still here", isFinal: true });
      await vi.advanceTimersByTimeAsync(200);
      expect(h.realtime.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
