import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { parseKeyring } from "../../src/common/crypto/encryption-keyring.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type {
  RealtimeSession, RuntimeAudioFrame, RuntimeModelRequest, RuntimeModelResponse,
  RuntimeTranscript, RuntimeVoiceRequest, TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";
import type { CallArtifactLogEvent } from "../../src/modules/runtime/logging/call-artifact-log-events.js";
import type { CallArtifactLogger } from "../../src/modules/runtime/logging/call-artifact-logger.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";
import { TtsCache, type TtsCacheStore } from "../../src/modules/runtime/speech/tts-cache.js";

/*
 * M3B slice 5: speculative synthesis inside a live reply. Chunks are synthesized ahead of playback,
 * so the silence between chunks is playout, not provider time-to-first-byte -- and none of that
 * changes truth: only published, played chunks are heard, committed or cached.
 */

// Each sentence is past the default 30-character chunk minimum, so each is its own chunk.
const FIRST = "Your order shipped out yesterday afternoon.";
const SECOND = "It should arrive by Friday morning at the latest.";
const THIRD = "You will get a tracking email within the hour.";
const REPLY = `${FIRST} ${SECOND} ${THIRD}`;

const frameOf = (text: string): RuntimeAudioFrame => ({ data: new TextEncoder().encode(text), sampleRateHz: 24_000, channels: 1 });

function snapshot(): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Published", reusableTools: [], tools: [], files: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "model", temperature: 0, systemPrompt: "prompt", firstMessage: "hello", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "voice", name: "Voice" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  };
}

function harness(
  ttsCache?: TtsCache,
  version: AssistantVersionSnapshot = snapshot(),
  artifactLog?: CallArtifactLogger,
) {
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
    generate: vi.fn(async (_input: RuntimeModelRequest, _signal: AbortSignal): Promise<RuntimeModelResponse> => ({ text: REPLY, toolCalls: [] })),
  };
  const voice = { synthesize: vi.fn(async function* (input: RuntimeVoiceRequest, _signal: AbortSignal) { yield frameOf(input.text); }) };
  const session = new RuntimeSession({
    orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "version", snapshot: version, complianceMode: "off",
  }, {
    realtime: { open: vi.fn(async () => realtime) },
    transcriber: { open: vi.fn(async () => transcriber) },
    model, voice,
    ...(ttsCache ? { ttsCache } : {}),
  }, undefined, undefined, undefined, undefined, artifactLog);
  return { session, realtime, model, voice, transcript: (value: RuntimeTranscript) => transcriptHandler(value) };
}

const published = (h: ReturnType<typeof harness>) =>
  vi.mocked(h.realtime.publishAudio).mock.calls.map(([frame]) => new TextDecoder().decode(frame.data));
const synthesized = (h: ReturnType<typeof harness>) => h.voice.synthesize.mock.calls.map(([input]) => input.text);
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

function cache() {
  const store: TtsCacheStore = { get: vi.fn(async () => null), set: vi.fn(async () => undefined) };
  const crypto = EncryptionService.withKeyring(parseKeyring({ masterKeyBase64: randomBytes(32).toString("base64") }));
  return { store, cache: new TtsCache(store, crypto, { ttlSeconds: 600, maxEntryBytes: 1_048_576, readBudgetMs: 200 }) };
}

describe("speculative synthesis in a reply", () => {
  it("synthesizes the next chunks before the first has finished playing", async () => {
    const h = harness();
    const firstPlayed = deferred<"played">();
    h.realtime.awaitPlayout = vi.fn().mockImplementationOnce(() => firstPlayed.promise).mockResolvedValue("played");
    await h.session.start();
    const turn = h.transcript({ text: "where is my order", isFinal: true });

    await vi.waitFor(() => expect(h.realtime.awaitPlayout).toHaveBeenCalledOnce());
    // Chunk one is still playing; chunks two and three are already synthesized, not published.
    await vi.waitFor(() => expect(synthesized(h)).toEqual([FIRST, SECOND, THIRD]));
    expect(published(h)).toEqual([FIRST]);

    firstPlayed.resolve("played");
    await turn;
    expect(published(h)).toEqual([FIRST, SECOND, THIRD]);
    // No chunk was synthesized twice to get there.
    expect(h.voice.synthesize).toHaveBeenCalledTimes(3);
    expect(h.session.history().at(-1)).toEqual({ role: "assistant", content: REPLY });
  });

  it("publishes, commits and caches nothing past the chunk a barge-in cleared", async () => {
    const { store, cache: ttsCache } = cache();
    const h = harness(ttsCache);
    let thirdSignal: AbortSignal | undefined;
    h.voice.synthesize.mockImplementation(async function* (input: RuntimeVoiceRequest, signal: AbortSignal) {
      if (input.text === THIRD) {
        // Still synthesizing when the reply ends: it must be stopped, not left running.
        thirdSignal = signal;
        await new Promise<void>((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }); });
        return;
      }
      yield frameOf(input.text);
    });
    const firstPlayed = deferred<"played" | "cleared">();
    h.realtime.awaitPlayout = vi.fn().mockImplementationOnce(() => firstPlayed.promise).mockResolvedValue("played");
    await h.session.start();
    const turn = h.transcript({ text: "where is my order", isFinal: true });

    await vi.waitFor(() => expect(synthesized(h)).toEqual([FIRST, SECOND, THIRD]));
    await vi.waitFor(() => expect(store.set).toHaveBeenCalledTimes(1));
    firstPlayed.resolve("cleared");
    await turn;
    await new Promise((resolve) => { setTimeout(resolve, 20); });

    expect(published(h)).toEqual([FIRST]);
    expect(h.session.history().filter((message) => message.role === "assistant")).toEqual([]);
    // Only the chunk that was published is cached; the ones synthesized ahead were never heard.
    expect(store.set).toHaveBeenCalledTimes(1);
    // And nothing synthesized ahead outlives the reply.
    expect(thirdSignal?.aborted).toBe(true);
  });

  it("ends the reply after the played chunk when a chunk synthesized ahead fails, without another voice", async () => {
    const h = harness();
    h.voice.synthesize.mockImplementation(async function* (input: RuntimeVoiceRequest) {
      if (input.text === SECOND) throw Object.assign(new Error("bad request"), { status: 400 });
      yield frameOf(input.text);
    });
    await h.session.start();
    await h.transcript({ text: "where is my order", isFinal: true });

    expect(published(h)).toEqual([FIRST]);
    // What played is what history holds; the failure never reaches the chunks after it.
    expect(h.session.history().filter((message) => message.role === "assistant")).toEqual([{ role: "assistant", content: FIRST }]);
  });

  it("records a reply interrupted while waiting for the model's next chunk as aborted, not completed", async () => {
    const events: CallArtifactLogEvent[] = [];
    const h = harness(undefined, snapshot(), { append: async (event) => { events.push(event); } });
    // One complete chunk, then the model is still thinking when the caller barges in.
    const stream = vi.fn(async function* (_request: RuntimeModelRequest, signal: AbortSignal) {
      yield { type: "text" as const, text: `${FIRST} ` };
      await new Promise<void>((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }); });
      throw new DOMException("Model generation aborted.", "AbortError");
    });
    Object.assign(h.model, { stream });
    await h.session.start();
    const turn = h.transcript({ text: "where is my order", isFinal: true });

    await vi.waitFor(() => expect(published(h)).toEqual([FIRST]));
    await vi.waitFor(() => expect(h.realtime.awaitPlayout).toHaveBeenCalledOnce());
    await h.transcript({ text: "never mind", isFinal: false });
    await turn;

    const synthesisEvents = events.filter((event) => event.type.startsWith("voice.synthesis."));
    expect(synthesisEvents.map((event) => [event.type, event.outcome])).toEqual([["voice.synthesis.failed", "aborted"]]);
  });

  it("retries a chunk that failed transiently before anything played, as a new synthesis in the same voice", async () => {
    const h = harness();
    let failures = 0;
    h.voice.synthesize.mockImplementation(async function* (input: RuntimeVoiceRequest) {
      if (input.text === FIRST && failures === 0) {
        failures += 1;
        throw Object.assign(new Error("unavailable"), { status: 503 });
      }
      yield frameOf(input.text);
    });
    await h.session.start();
    await h.transcript({ text: "where is my order", isFinal: true });

    expect(synthesized(h).filter((text) => text === FIRST)).toHaveLength(2);
    expect(published(h)).toEqual([FIRST, SECOND, THIRD]);
    expect(h.session.history().at(-1)).toEqual({ role: "assistant", content: REPLY });
  });

  it("never plays a reply in two voices when the voice falls back while later chunks were synthesized ahead", async () => {
    const version = snapshot();
    version.voice = {
      provider: "openai", voiceId: "primary", name: "Primary",
      fallbackPlan: { voices: [{ provider: "openai", voiceId: "backup", name: "Backup" }] },
    } as AssistantVersionSnapshot["voice"];
    const h = harness(undefined, version);
    h.voice.synthesize.mockImplementation(async function* (input: RuntimeVoiceRequest) {
      // The primary voice can still say the later chunks; it fails only on the first, before anything plays.
      // A rejected credential is not worth retrying, so this goes straight to the fallback voice.
      if (input.voiceId === "primary" && input.text === FIRST) throw Object.assign(new Error("rejected"), { status: 401 });
      yield frameOf(`${input.voiceId}:${input.text}`);
    });
    await h.session.start();
    await h.transcript({ text: "where is my order", isFinal: true });

    // Chunks two and three had already been synthesized in the primary voice; none of that audio plays.
    expect(synthesized(h)).toEqual(expect.arrayContaining([SECOND, THIRD]));
    expect(published(h)).toEqual([`backup:${FIRST}`, `backup:${SECOND}`, `backup:${THIRD}`]);
    expect(h.session.history().at(-1)).toEqual({ role: "assistant", content: REPLY });
  });
});
