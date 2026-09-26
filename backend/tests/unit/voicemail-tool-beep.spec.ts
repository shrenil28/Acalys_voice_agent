import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type {
  RealtimeSession, RuntimeAudioFrame, RuntimeModelRequest, RuntimeModelResponse, RuntimeTranscript, RuntimeVoiceRequest,
  TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";
import type { ResolvedVoicemailTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import {
  RECORDING_CUE_MAX_WAIT_MS, RECORDING_CUE_SILENCE_MS, RecordingCueWaiter,
} from "../../src/modules/runtime/voicemail/recording-cue.js";

/*
 * A Voicemail Tool with beep detection: the model has decided a mailbox answered, and the
 * message must start on the recording, not over the rest of the greeting.
 */

const RATE = 16_000;
const FRAME_MS = 20;

function pcm(sample: (t: number) => number, ms: number): RuntimeAudioFrame[] {
  const frames: RuntimeAudioFrame[] = [];
  const perFrame = (RATE * FRAME_MS) / 1_000;
  for (let frame = 0; frame < Math.round(ms / FRAME_MS); frame += 1) {
    const view = new DataView(new ArrayBuffer(perFrame * 2));
    for (let index = 0; index < perFrame; index += 1) {
      const t = (frame * perFrame + index) / RATE;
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

describe("recording cue", () => {
  beforeEach(() => { phase = 0; });

  const feed = (waiter: RecordingCueWaiter, frames: RuntimeAudioFrame[], fromMs: number) => {
    let at = fromMs;
    for (const frame of frames) {
      at += FRAME_MS;
      const cue = waiter.audio(frame, at);
      if (cue) return { cue, at };
    }
    return { cue: null, at };
  };

  it("fires on the beep that ends a greeting", () => {
    const waiter = new RecordingCueWaiter(0);
    expect(feed(waiter, pcm(speech, 1_000), 0).cue).toBeNull();
    // A short pause inside the greeting is not the end of it.
    expect(feed(waiter, pcm(silence, 300), 1_000).cue).toBeNull();
    const heard = feed(waiter, [...pcm(beep, 400), ...pcm(silence, 200)], 1_300);
    expect(heard.cue).toBe("beep");
    expect(heard.at).toBeLessThan(1_300 + 700);
  });

  it("fires on silence when the greeting (and any beep) finished before waiting began", () => {
    const waiter = new RecordingCueWaiter(10_000);
    expect(waiter.tick(10_000 + RECORDING_CUE_SILENCE_MS - 1)).toBeNull();
    expect(waiter.tick(10_000 + RECORDING_CUE_SILENCE_MS)).toBe("silence");
  });

  it("fires on silence after the greeting ends without a beep", () => {
    const waiter = new RecordingCueWaiter(0);
    feed(waiter, pcm(speech, 1_500), 0);
    const quiet = feed(waiter, pcm(silence, 2_000), 1_500);
    expect(quiet.cue).toBe("silence");
    expect(quiet.at).toBeGreaterThanOrEqual(1_500 + RECORDING_CUE_SILENCE_MS);
  });

  it("gives up waiting on a line that never goes quiet", () => {
    const waiter = new RecordingCueWaiter(0, 2_000);
    const held = feed(waiter, pcm(speech, 3_000), 0);
    expect(held.cue).toBe("timeout");
    expect(held.at).toBeGreaterThanOrEqual(2_000);
    expect(RECORDING_CUE_MAX_WAIT_MS).toBe(20_000);
  });
});

function snapshot(): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Published", reusableTools: [], tools: [], files: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "model", temperature: 0, systemPrompt: "prompt", firstMessage: "hello", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "voice", name: "Voice" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 120, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
  };
}

function harness(tool: Partial<ResolvedVoicemailTool>) {
  let audioHandler: (value: RuntimeAudioFrame) => void | Promise<void> = () => undefined;
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  const realtime: RealtimeSession = {
    onParticipantAudio: (handler) => { audioHandler = handler; },
    onParticipantSpeechStart: () => undefined,
    onParticipantLeft: () => undefined,
    onError: () => undefined,
    publishAudio: vi.fn(async () => undefined), clearPublishedAudio: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
    awaitPlayout: vi.fn(async () => "played" as const),
  };
  const transcriber: TranscriberSession = {
    onTranscript: (handler) => { transcriptHandler = handler; },
    onSpeechStart: () => undefined, onError: () => undefined,
    send: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
  };
  const model = {
    generate: vi.fn(async (_input: RuntimeModelRequest): Promise<RuntimeModelResponse> => ({
      text: "", toolCalls: [{ callId: "call_1", name: "leave_voicemail", arguments: "{}" }],
    })),
  };
  const spoken: string[] = [];
  const voice = {
    synthesize: vi.fn(async function* (input: RuntimeVoiceRequest) {
      spoken.push(input.text);
      yield { data: new Uint8Array(2), sampleRateHz: 24_000, channels: 1 as const };
    }),
  };
  const admission = {
    orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "version", snapshot: snapshot(),
    complianceMode: "off" as const,
  };
  const mailbox: ResolvedVoicemailTool = {
    toolId: "tool_vm", versionId: "tv_vm", name: "leave_voicemail", description: "",
    mode: "custom", script: "This is Acme, please call us back.", ...tool,
  };
  const tools = buildRuntimeToolSet(admission.snapshot, {
    tools: [], voicemail: [mailbox],
    client: { send: async () => ({ outcome: "error" as const, reason: "not_configured" as const }) },
  });
  const session = new RuntimeSession(admission, {
    realtime: { open: vi.fn(async () => realtime) },
    transcriber: { open: vi.fn(async () => transcriber) },
    model, voice,
  }, tools);
  return {
    session, spoken,
    async play(frames: RuntimeAudioFrame[]) {
      for (const frame of frames) {
        await audioHandler(frame);
        await vi.advanceTimersByTimeAsync(FRAME_MS);
      }
    },
    say: (text: string) => transcriptHandler({ text, isFinal: true }),
  };
}

describe("a Voicemail Tool with beep detection", () => {
  beforeEach(() => {
    phase = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "hrtime", "Date"] });
  });
  afterEach(() => { vi.useRealTimers(); });

  it("says nothing over the rest of the greeting, and leaves the message at the beep", async () => {
    const h = harness({ beepDetection: true });
    await h.session.start();
    const turn = h.say("Hi, you've reached Ada, please leave a message after the tone");
    await h.play(pcm(speech, 2_000));
    expect(h.spoken).toEqual([]);
    await h.play([...pcm(beep, 400), ...pcm(silence, 200)]);
    await turn;
    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "voicemail" });
    expect(h.spoken).toEqual(["This is Acme, please call us back."]);
  });

  it("leaves it once the line goes quiet when the beep already passed", async () => {
    const h = harness({ beepDetection: true });
    await h.session.start();
    const turn = h.say("please leave a message after the tone");
    await vi.advanceTimersByTimeAsync(RECORDING_CUE_SILENCE_MS - 200);
    expect(h.spoken).toEqual([]);
    await vi.advanceTimersByTimeAsync(400);
    await turn;
    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "voicemail" });
    expect(h.spoken).toEqual(["This is Acme, please call us back."]);
  });

  it("speaks immediately when beep detection is off, exactly as before", async () => {
    const h = harness({});
    await h.session.start();
    await h.say("please leave a message after the tone");
    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "voicemail" });
    expect(h.spoken).toEqual(["This is Acme, please call us back."]);
  });

  it("leaves nothing when the call ends while it waits", async () => {
    const h = harness({ beepDetection: true });
    await h.session.start();
    const turn = h.say("please leave a message after the tone");
    await h.play(pcm(speech, 500));
    await h.session.stop();
    await turn;
    await vi.advanceTimersByTimeAsync(RECORDING_CUE_MAX_WAIT_MS);
    expect(h.spoken).toEqual([]);
  });
});
