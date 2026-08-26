import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type { RealtimeSession, RuntimeAudioFrame, RuntimeTranscript, RuntimeVoiceRequest, TranscriberSession } from "../../src/modules/runtime/runtime-adapters.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";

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

function harness(version = snapshot()) {
  let audioHandler: (value: RuntimeAudioFrame) => void | Promise<void> = () => undefined;
  let speechHandler: () => void | Promise<void> = () => undefined;
  let leftHandler: () => void | Promise<void> = () => undefined;
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  const realtime: RealtimeSession = {
    onParticipantAudio: (handler) => { audioHandler = handler; },
    onParticipantSpeechStart: (handler) => { speechHandler = handler; },
    onParticipantLeft: (handler) => { leftHandler = handler; },
    publishAudio: vi.fn(async () => undefined), clearPublishedAudio: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
  };
  const transcriber: TranscriberSession = {
    onTranscript: (handler) => { transcriptHandler = handler; }, send: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
  };
  const model = { generate: vi.fn(async () => "answer") };
  const voice = { synthesize: vi.fn(async function* (_input: RuntimeVoiceRequest, _signal: AbortSignal) { yield frame; }) };
  const realtimeAdapter = { open: vi.fn(async (_input: { sessionId: string; callId: string }, _signal: AbortSignal) => realtime) };
  const transcriberAdapter = { open: vi.fn(async (_input: { sessionId: string; model: string; language: string }, _signal: AbortSignal) => transcriber) };
  const session = new RuntimeSession({ callId: "call", sessionId: "session", assistantVersionId: "version", snapshot: version }, {
    realtime: realtimeAdapter, transcriber: transcriberAdapter, model, voice,
  });
  return {
    session, realtime, transcriber, model, voice, realtimeAdapter, transcriberAdapter,
    audio: (value = frame) => audioHandler(value), speech: () => speechHandler(), left: () => leftHandler(),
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
    let resolveModel!: (text: string) => void;
    const h = harness();
    h.model.generate.mockImplementation(() => new Promise<string>((resolve) => { resolveModel = resolve; }));
    await h.session.start();
    const turn = h.transcript({ text: "first", isFinal: true });
    await vi.waitFor(() => expect(h.model.generate).toHaveBeenCalledOnce());
    await h.transcript({ text: "partial interruption", isFinal: false });
    resolveModel("stale answer");
    await turn;
    expect(h.voice.synthesize).not.toHaveBeenCalled();
    expect(h.session.history()).toEqual([{ role: "user", content: "first" }]);
  });

  it("treats the abort signal as authoritative when a cancelled model rejects generically", async () => {
    let rejectModel!: (error: Error) => void;
    const h = harness();
    h.model.generate.mockImplementation(() => new Promise<string>((_resolve, reject) => { rejectModel = reject; }));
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
    h.model.generate.mockResolvedValueOnce("   ");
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

  it("resets the silence deadline as participant audio continues", async () => {
    vi.useFakeTimers();
    try {
      const configured = snapshot();
      configured.advanced.silenceTimeoutSeconds = 1;
      const h = harness(configured);
      await h.session.start();
      await vi.advanceTimersByTimeAsync(900);
      await h.audio();
      await vi.advanceTimersByTimeAsync(200);
      expect(h.realtime.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(800);
      await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "silence_timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});
