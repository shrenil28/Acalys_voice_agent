import { stt } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeTranscript, TranscriberSession } from "../../src/modules/runtime/runtime-adapters.js";

/*
 * The Deepgram transcriber adapter against the LiveKit agents library it is built on. Only the provider
 * plugin's `STT` is replaced -- it would otherwise open a socket to Deepgram. The speech event types are
 * the real library's and every frame is a real rtc-node `AudioFrame`, so an upgrade that renames an event
 * or changes the frame contract fails here rather than on a live call.
 */

type FakeEvent = { type: stt.SpeechEventType; alternatives?: { text: string }[] };

const fake = vi.hoisted(() => {
  const state = {
    options: [] as Record<string, unknown>[],
    engines: [] as { closed: number }[],
    streams: [] as FakeStream[],
  };
  class FakeStream {
    frames: unknown[] = [];
    inputEnded = 0;
    closed = 0;
    private queue: (FakeEvent | "end" | Error)[] = [];
    private wake: (() => void) | null = null;
    pushFrame(frame: unknown) { this.frames.push(frame); }
    endInput() { this.inputEnded += 1; }
    close() { this.closed += 1; }
    emit(item: FakeEvent | "end" | Error) {
      this.queue.push(item);
      this.wake?.();
      this.wake = null;
    }
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (this.queue.length === 0) await new Promise<void>((resolve) => { this.wake = resolve; });
        const item = this.queue.shift()!;
        if (item === "end") return;
        if (item instanceof Error) throw item;
        yield item;
      }
    }
  }
  class FakeSTT {
    private readonly record = { closed: 0 };
    constructor(options: Record<string, unknown>) {
      state.options.push(options);
      state.engines.push(this.record);
    }
    stream() {
      const stream = new FakeStream();
      state.streams.push(stream);
      return stream;
    }
    async close() { this.record.closed += 1; }
  }
  return { state, FakeSTT };
});

vi.mock("@livekit/agents-plugin-deepgram", () => ({ STT: fake.FakeSTT }));

const { DeepgramTranscriberAdapter } = await import("../../src/modules/runtime/adapters/deepgram-transcriber-adapter.js");

const input = { sessionId: "session_1", model: "Nova 3", language: "en-US" };
const flush = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

async function open(): Promise<{ session: TranscriberSession; transcripts: RuntimeTranscript[]; speechStarts: number[]; errors: Error[] }> {
  const session = await new DeepgramTranscriberAdapter("dg-test").open(input, new AbortController().signal);
  const transcripts: RuntimeTranscript[] = [];
  const speechStarts: number[] = [];
  const errors: Error[] = [];
  session.onTranscript((value) => { transcripts.push(value); });
  session.onSpeechStart(() => { speechStarts.push(Date.now()); });
  session.onError((error) => { errors.push(error); });
  return { session, transcripts, speechStarts, errors };
}

const event = (type: stt.SpeechEventType, text?: string): FakeEvent =>
  (text === undefined ? { type } : { type, alternatives: [{ text }] });

beforeEach(() => {
  fake.state.options.length = 0;
  fake.state.engines.length = 0;
  fake.state.streams.length = 0;
});

describe("opening a transcriber", () => {
  it("configures streaming recognition with interim results on 16 kHz mono, and a normalized model id", async () => {
    await open();
    expect(fake.state.options[0]).toEqual({
      apiKey: "dg-test", model: "nova-3", language: "en-US", interimResults: true, sampleRate: 16_000, numChannels: 1,
    });
  });

  it("refuses when the signal already fired, and closes what it opened when the abort lands during open", async () => {
    const aborted = new AbortController();
    aborted.abort();
    await expect(new DeepgramTranscriberAdapter("dg-test").open(input, aborted.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fake.state.options).toHaveLength(0);

    const late = new AbortController();
    const signal = late.signal;
    // Fires between engine construction and the post-start check.
    Object.defineProperty(signal, "aborted", { get: (() => { let reads = 0; return () => (reads += 1) > 1; })() });
    await expect(new DeepgramTranscriberAdapter("dg-test").open(input, signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fake.state.streams[0]!.inputEnded).toBe(1);
    expect(fake.state.engines[0]!.closed).toBe(1);
  });
});

describe("recognizing speech with the library's event types", () => {
  it("forwards interim text, resets on speech start, and emits one final utterance at end of speech", async () => {
    const { transcripts, speechStarts } = await open();
    const stream = fake.state.streams[0]!;

    stream.emit(event(stt.SpeechEventType.START_OF_SPEECH));
    stream.emit(event(stt.SpeechEventType.INTERIM_TRANSCRIPT, "cancel my"));
    stream.emit(event(stt.SpeechEventType.INTERIM_TRANSCRIPT, "   "));
    stream.emit(event(stt.SpeechEventType.FINAL_TRANSCRIPT, "cancel my order"));
    stream.emit(event(stt.SpeechEventType.FINAL_TRANSCRIPT, "number seven"));
    stream.emit(event(stt.SpeechEventType.END_OF_SPEECH));
    await flush();

    expect(speechStarts).toHaveLength(1);
    expect(transcripts).toEqual([
      { text: "cancel my", isFinal: false },
      { text: "cancel my order number seven", isFinal: true },
    ]);
  });

  it("prefers the text end of speech carries over the segments it collected", async () => {
    const { transcripts } = await open();
    const stream = fake.state.streams[0]!;

    stream.emit(event(stt.SpeechEventType.START_OF_SPEECH));
    stream.emit(event(stt.SpeechEventType.FINAL_TRANSCRIPT, "hello"));
    stream.emit(event(stt.SpeechEventType.END_OF_SPEECH, "hello there"));
    // Its segments were consumed with it, so an empty end of speech says nothing.
    stream.emit(event(stt.SpeechEventType.END_OF_SPEECH));
    await flush();

    expect(transcripts).toEqual([{ text: "hello there", isFinal: true }]);
  });

  it("starts a new utterance clean: segments heard before speech start never join it", async () => {
    const { transcripts } = await open();
    const stream = fake.state.streams[0]!;

    stream.emit(event(stt.SpeechEventType.FINAL_TRANSCRIPT, "stale segment"));
    stream.emit(event(stt.SpeechEventType.START_OF_SPEECH));
    stream.emit(event(stt.SpeechEventType.FINAL_TRANSCRIPT, "hello"));
    stream.emit(event(stt.SpeechEventType.END_OF_SPEECH));
    await flush();

    expect(transcripts).toEqual([{ text: "hello", isFinal: true }]);
  });
});

describe("sending audio", () => {
  it("pushes PCM16 as a real AudioFrame with its rate, channels and samples per channel", async () => {
    const { session } = await open();
    const pcm = new Int16Array([100, -100, 2_000, -2_000]);
    await session.send({ data: new Uint8Array(pcm.buffer), sampleRateHz: 16_000, channels: 2 });

    const frame = fake.state.streams[0]!.frames[0] as AudioFrame;
    expect(frame).toBeInstanceOf(AudioFrame);
    expect(frame.sampleRate).toBe(16_000);
    expect(frame.channels).toBe(2);
    expect(frame.samplesPerChannel).toBe(2);
    expect([...frame.data]).toEqual([100, -100, 2_000, -2_000]);
  });

  it("refuses audio that is not whole 16-bit samples", async () => {
    const { session } = await open();
    await expect(session.send({ data: new Uint8Array([1, 2, 3]), sampleRateHz: 16_000, channels: 1 })).rejects.toThrow(/PCM16/);
    expect(fake.state.streams[0]!.frames).toHaveLength(0);
  });
});

describe("failures and closing", () => {
  it("reports a stream that ends while the session is open, even before an error handler is registered", async () => {
    const session = await new DeepgramTranscriberAdapter("dg-test").open(input, new AbortController().signal);
    fake.state.streams[0]!.emit("end");
    await flush();

    const errors: Error[] = [];
    session.onError((error) => { errors.push(error); });
    await flush();
    expect(errors.map((error) => error.message)).toEqual(["Transcriber stream ended unexpectedly."]);
  });

  it("reports a provider stream error to the handler", async () => {
    const { errors } = await open();
    fake.state.streams[0]!.emit(new Error("socket closed by provider"));
    await flush();
    expect(errors.map((error) => error.message)).toEqual(["socket closed by provider"]);
  });

  it("closes once: ends input, closes the stream and the engine, then ignores audio and events", async () => {
    const { session, transcripts, errors } = await open();
    const stream = fake.state.streams[0]!;

    await session.close();
    await session.close();
    expect(stream.inputEnded).toBe(1);
    expect(stream.closed).toBe(1);
    expect(fake.state.engines[0]!.closed).toBe(1);

    await session.send({ data: new Uint8Array(4), sampleRateHz: 16_000, channels: 1 });
    stream.emit(event(stt.SpeechEventType.END_OF_SPEECH, "after close"));
    stream.emit("end");
    await flush();
    expect(stream.frames).toHaveLength(0);
    expect(transcripts).toEqual([]);
    expect(errors).toEqual([]);
  });
});
