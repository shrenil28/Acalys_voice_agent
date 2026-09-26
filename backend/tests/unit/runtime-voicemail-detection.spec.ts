import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type {
  RealtimeSession, RuntimeAudioFrame, RuntimeModelRequest, RuntimeModelResponse, RuntimeTranscript, RuntimeVoiceRequest,
  TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";
import {
  RuntimeSession, parseModelVerdict, type AdmittedAssistantRuntime, type RecordedVoicemailDetection,
} from "../../src/modules/runtime/runtime-session.js";

const RATE = 16_000;
const FRAME_MS = 20;

function pcm(sample: (t: number) => number, ms: number, startS = 0): RuntimeAudioFrame[] {
  const frames: RuntimeAudioFrame[] = [];
  const perFrame = (RATE * FRAME_MS) / 1_000;
  const count = Math.round(ms / FRAME_MS);
  for (let frame = 0; frame < count; frame += 1) {
    const view = new DataView(new ArrayBuffer(perFrame * 2));
    for (let index = 0; index < perFrame; index += 1) {
      const t = startS + (frame * perFrame + index) / RATE;
      view.setInt16(index * 2, Math.round(Math.max(-1, Math.min(1, sample(t))) * 32_767), true);
    }
    frames.push({ data: new Uint8Array(view.buffer), sampleRateHz: RATE, channels: 1 });
  }
  return frames;
}
let phase = 0;
const speech = (t: number) => {
  phase += (2 * Math.PI * (140 + 30 * Math.sin(2 * Math.PI * 1.7 * t))) / RATE;
  let sum = 0;
  for (let harmonic = 1; harmonic <= 12; harmonic += 1) sum += Math.sin(phase * harmonic) / harmonic;
  return 0.18 * (0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t)) * sum;
};
const beep = (t: number) => 0.25 * Math.sin(2 * Math.PI * 1_000 * t);
const silence = () => 0;

const PLAN = {
  detector: "runtime" as const, type: "audio" as const, beepMaxWaitSeconds: 30,
  backoff: { startAtSeconds: 5, frequencySeconds: 5, maxRetries: 6 },
};

function snapshot(options: {
  message?: string;
  detection?: unknown;
  firstMessageMode?: AssistantVersionSnapshot["model"]["firstMessageMode"];
} = {}): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Outbound", reusableTools: [], tools: [], files: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: {
      provider: "openai", model: "model", temperature: 0, systemPrompt: "prompt",
      firstMessage: "Hi, this is Acme calling about your order.", firstMessageMode: options.firstMessageMode ?? "user-speaks-first",
    },
    voice: { provider: "openai", voiceId: "voice", name: "Voice" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: {
      silenceTimeoutSeconds: 120, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false,
      voicemailMessage: options.message ?? "Hi, it's Acme. Please call us back.",
      voicemailDetection: (options.detection ?? PLAN) as never,
    },
  } as AssistantVersionSnapshot;
}

function harness(
  version: AssistantVersionSnapshot,
  callType: string,
  classify?: (request: RuntimeModelRequest) => string,
  gate?: Promise<void>,
) {
  let audioHandler: (value: RuntimeAudioFrame) => void | Promise<void> = () => undefined;
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  const realtime: RealtimeSession = {
    onParticipantAudio: (handler) => { audioHandler = handler; },
    onParticipantSpeechStart: () => undefined,
    onParticipantLeft: () => undefined,
    onError: () => undefined,
    publishAudio: vi.fn(async () => undefined),
    clearPublishedAudio: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    awaitPlayout: vi.fn(async () => "played" as const),
  };
  const transcriber: TranscriberSession = {
    onTranscript: (handler) => { transcriptHandler = handler; },
    onSpeechStart: () => undefined, onError: () => undefined,
    send: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
  };
  const model = {
    generate: vi.fn(async (request: RuntimeModelRequest): Promise<RuntimeModelResponse> => (
      request.systemPrompt.includes("who answered")
        ? { text: classify?.(request) ?? "{\"verdict\":\"unknown\",\"confidence\":0}", toolCalls: [] }
        : { text: "Thanks for picking up!", toolCalls: [] }
    )),
  };
  const spoken: string[] = [];
  const voice = {
    synthesize: vi.fn(async function* (request: RuntimeVoiceRequest) {
      spoken.push(request.text);
      if (gate) await gate;
      yield { data: new Uint8Array(2), sampleRateHz: 24_000, channels: 1 as const };
    }),
  };
  const recorded: RecordedVoicemailDetection[] = [];
  const admission = {
    orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "version", snapshot: version,
    call: { type: callType, status: "in-progress", assistantId: "assistant" },
  } as unknown as AdmittedAssistantRuntime;
  const session = new RuntimeSession(
    admission,
    {
      realtime: { open: vi.fn(async () => realtime) },
      transcriber: { open: vi.fn(async () => transcriber) },
      model, voice,
    },
    undefined, undefined, undefined, undefined, undefined, 1, undefined, undefined, undefined, undefined, undefined,
    async (outcome) => { recorded.push(outcome); },
  );
  return {
    session, realtime, model, spoken, recorded,
    /** Push frames in real time order, advancing the clock one frame at a time. */
    async play(frames: RuntimeAudioFrame[]) {
      for (const frame of frames) {
        await audioHandler(frame);
        await vi.advanceTimersByTimeAsync(FRAME_MS);
      }
    },
    say: (text: string) => transcriptHandler({ text, isFinal: true }),
    wait: (ms: number) => vi.advanceTimersByTimeAsync(ms),
  };
}

describe("automatic voicemail detection in a live runtime", () => {
  beforeEach(() => {
    phase = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "hrtime", "Date"] });
  });
  afterEach(() => { vi.useRealTimers(); });

  it("recognises a mailbox, holds its reply, waits for the beep, leaves the message and ends the call", async () => {
    const h = harness(snapshot(), "outboundPhoneCall");
    await h.session.start();
    await h.play(pcm(speech, 2_500));
    await h.say("Hi, you've reached John. Please leave a message after the tone.");
    await h.play(pcm(speech, 2_700, 2.5));
    await h.play(pcm(silence, 400));
    await h.play(pcm(beep, 400));
    await h.play(pcm(silence, 400));
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "voicemail_detected" });

    // Nothing was said TO the greeting; the configured message was left, once.
    expect(h.model.generate).not.toHaveBeenCalledWith(expect.objectContaining({ systemPrompt: "prompt" }), expect.anything());
    expect(h.spoken).toEqual(["Hi, it's Acme. Please call us back."]);
    expect(h.recorded).toEqual([expect.objectContaining({
      decision: expect.objectContaining({ answerKind: "machine" }),
      beepObserved: true,
      deliveryOutcome: "voicemail_left",
    })]);
    expect(h.recorded[0]!.monitoringSeconds).toBeGreaterThan(5);
    // The greeting is still in history: it is what the line said.
    expect(h.session.history()).toEqual([
      { role: "user", content: "Hi, you've reached John. Please leave a message after the tone." },
      { role: "assistant", content: "Hi, it's Acme. Please call us back." },
    ]);
  });

  it("answers a person normally and records them as human", async () => {
    const h = harness(snapshot(), "outboundPhoneCall");
    await h.session.start();
    await h.say("Hello?");
    await h.wait(50);
    expect(h.spoken).toEqual(["Thanks for picking up!"]);
    expect(h.recorded).toEqual([expect.objectContaining({ decision: expect.objectContaining({ answerKind: "human" }) })]);
    await h.session.stop();
  });

  it.each(["inboundPhoneCall", "webCall"])("never runs on a %s", async (callType) => {
    const h = harness(snapshot(), callType);
    await h.session.start();
    await h.say("Hi, you've reached John. Please leave a message after the tone.");
    await h.wait(40_000);
    expect(h.spoken).toEqual(["Thanks for picking up!"]);
    expect(h.recorded).toEqual([]);
    await h.session.stop();
  });

  it("interrupts a greeting it is already speaking the moment a mailbox is suspected", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness(snapshot({ firstMessageMode: "assistant-speaks-first" }), "outboundPhoneCall", undefined, gate);
    const starting = h.session.start();
    await h.wait(10);
    // The greeting is still being synthesized when the mailbox speaks.
    expect(h.spoken).toEqual(["Hi, this is Acme calling about your order."]);
    await h.say("Please leave a message after the tone");
    await h.wait(10);
    expect(h.realtime.clearPublishedAudio).toHaveBeenCalled();
    release();
    await starting;
    expect(h.realtime.publishAudio).not.toHaveBeenCalled();
    await h.session.stop();
  });

  it("hangs up on a mailbox when the Assistant has no message to leave", async () => {
    const h = harness(snapshot({ message: "" }), "outboundPhoneCall");
    await h.session.start();
    await h.say("You have reached the Smiths, please leave a message after the tone.");
    await h.play(pcm(speech, 5_000));
    await h.play(pcm(silence, 600));
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "voicemail_detected" });
    expect(h.spoken).toEqual([]);
    expect(h.recorded[0]).toMatchObject({ deliveryOutcome: "no_message", decision: { answerKind: "machine" } });
  });

  it("uses a confident model verdict at a checkpoint, and meters the classification", async () => {
    const h = harness(snapshot(), "outboundPhoneCall", () => "{\"verdict\":\"machine\",\"confidence\":0.92}");
    await h.session.start();
    await h.say("It's the Patel household");
    await h.wait(5_100);
    await h.play(pcm(speech, 5_000));
    await h.play(pcm(silence, 2_000));
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "voicemail_detected" });
    expect(h.recorded[0]).toMatchObject({
      classifications: 1, classificationsByProvider: [{ providerKey: "openai", count: 1 }], decision: { answerKind: "machine" },
    });
  });

  it("stops deciding when the call ends mid-detection", async () => {
    const h = harness(snapshot(), "outboundPhoneCall");
    await h.session.start();
    await h.say("Please leave a message");
    await h.session.stop();
    await h.play(pcm(beep, 400));
    await h.wait(40_000);
    expect(h.spoken).toEqual([]);
    expect(h.recorded).toEqual([]);
  });
});

describe("model verdict parsing", () => {
  it.each([
    ["{\"verdict\":\"machine\",\"confidence\":0.9}", { verdict: "machine", confidence: 0.9 }],
    ["Sure: {\"verdict\": \"human\", \"confidence\": 1.7}", { verdict: "human", confidence: 1 }],
    ["{\"verdict\":\"robot\",\"confidence\":0.9}", { verdict: "unknown", confidence: 0.9 }],
    ["machine", { verdict: "unknown", confidence: 0 }],
    ["{not json}", { verdict: "unknown", confidence: 0 }],
  ])("%s", (text, expected) => {
    expect(parseModelVerdict(text)).toEqual(expected);
  });
});
