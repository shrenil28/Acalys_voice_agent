import { describe, expect, it } from "vitest";
import type { RuntimeAudioFrame } from "../../src/modules/runtime/runtime-adapters.js";
import { SpeculativeSynthesis } from "../../src/modules/runtime/speech/speculative-synthesis.js";

/*
 * Speculative synthesis decouples synthesizing a reply's chunks from playing them. Nothing here is
 * speech: it only prepares audio, bounded by the lookahead, that the consumer may or may not publish.
 */

const frameOf = (text: string): RuntimeAudioFrame => ({ data: new TextEncoder().encode(text), sampleRateHz: 24_000, channels: 1 });
const textOf = (frame: RuntimeAudioFrame) => new TextDecoder().decode(frame.data);
const tick = () => new Promise((resolve) => { setTimeout(resolve, 5); });

async function* from(segments: string[], failAfter?: Error) {
  for (const segment of segments) yield segment;
  if (failAfter) throw failAfter;
}

type Call = { speakable: string; voiceIndex: number; signal: AbortSignal; release: () => void; fail: (error: Error) => void };

/** A controllable voice: every attempt waits until the test releases (or fails) it. */
function voice() {
  const calls: Call[] = [];
  const synthesize = async (speakable: string, voiceIndex: number, signal: AbortSignal) => {
    let release!: () => void;
    let fail!: (error: Error) => void;
    const gate = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
    calls.push({ speakable, voiceIndex, signal, release, fail });
    return {
      meta: { voiceIndex },
      frames: (async function* () {
        await gate;
        yield frameOf(`${speakable}#${voiceIndex}`);
      })(),
    };
  };
  return { calls, synthesize };
}

function queue(segments: AsyncIterable<string>, options: { lookahead?: number; voiceIndex?: () => number; controller?: AbortController } = {}) {
  const v = voice();
  const controller = options.controller ?? new AbortController();
  const synthesis = new SpeculativeSynthesis(segments, {
    lookahead: options.lookahead ?? 2,
    signal: controller.signal,
    voiceIndex: options.voiceIndex ?? (() => 0),
    speakable: (segment) => segment.replace(/<[^>]*>/g, "").trim(),
    synthesize: v.synthesize,
  });
  synthesis.start();
  return { synthesis, calls: v.calls, controller };
}

async function collect(frames: AsyncIterable<RuntimeAudioFrame>) {
  const out: string[] = [];
  for await (const frame of frames) out.push(textOf(frame));
  return out;
}

describe("speculative synthesis", () => {
  it("starts synthesizing before anything is consumed, bounded by the lookahead", async () => {
    const { synthesis, calls } = queue(from(["one", "two", "three", "four", "five"]));
    await tick();
    // The chunk about to play plus two ahead.
    expect(calls.map((call) => call.speakable)).toEqual(["one", "two", "three"]);

    await synthesis.next();
    await synthesis.next();
    await tick();
    // Chunk two is playing: it and two after it.
    expect(calls.map((call) => call.speakable)).toEqual(["one", "two", "three", "four"]);
  });

  it("returns chunks in order, and never synthesizes one that renders to nothing", async () => {
    const { synthesis, calls } = queue(from(["one", "<flush />", "two"]));
    const order: string[] = [];
    for (let entry = await synthesis.next(); entry; entry = await synthesis.next()) order.push(entry.segment);
    expect(order).toEqual(["one", "<flush />", "two"]);
    expect(calls.map((call) => call.speakable)).toEqual(["one", "two"]);
  });

  it("hands over frames synthesized ahead, and waits for ones still coming", async () => {
    const { synthesis, calls } = queue(from(["one", "two"]));
    await tick();
    calls[1]!.release(); // two finishes before one is even consumed
    const first = await synthesis.next();
    const firstFrames = collect(synthesis.frames(first!));
    await tick();
    calls[0]!.release();
    expect(await firstFrames).toEqual(["one#0"]);
    expect(await collect(synthesis.frames((await synthesis.next())!))).toEqual(["two#0"]);
  });

  it("surfaces an attempt's failure to the consumer, and a silent completion as a failure", async () => {
    const failing = queue(from(["one"]));
    await tick();
    failing.calls[0]!.fail(new Error("provider down"));
    await expect(collect(failing.synthesis.frames((await failing.synthesis.next())!))).rejects.toThrow("provider down");

    const silent = new SpeculativeSynthesis(from(["one"]), {
      lookahead: 2, signal: new AbortController().signal, voiceIndex: () => 0, speakable: (text) => text,
      synthesize: async () => ({ meta: null, frames: (async function* () { /* nothing */ })() }),
    });
    silent.start();
    await expect(collect(silent.frames((await silent.next())!))).rejects.toThrow("without emitting audio");
  });

  it("restarts a chunk in a new voice and abandons the old attempt", async () => {
    let current = 0;
    const { synthesis, calls } = queue(from(["one", "two", "three"]), { voiceIndex: () => current });
    await tick();
    const first = (await synthesis.next())!;
    current = 1;
    synthesis.restart(first, 1);
    synthesis.restartAfter(first, 1);
    await tick();
    // The first attempts are abandoned, and every chunk synthesized ahead starts again in the new voice.
    expect(calls.slice(0, 3).every((call) => call.signal.aborted)).toBe(true);
    expect(calls.slice(3).map((call) => [call.speakable, call.voiceIndex])).toEqual([["one", 1], ["two", 1], ["three", 1]]);
    for (const call of calls.slice(3)) call.release();
    expect(await collect(synthesis.frames(first))).toEqual(["one#1"]);
    expect(synthesis.attemptOf(first)?.voiceIndex).toBe(1);
  });

  it("surfaces a source failure only after the chunks produced before it", async () => {
    const { synthesis } = queue(from(["one"], new Error("model failed")));
    expect((await synthesis.next())?.segment).toBe("one");
    await expect(synthesis.next()).rejects.toThrow("model failed");
  });

  it("aborts every attempt and ends when the reply is aborted", async () => {
    const { synthesis, calls, controller } = queue(from(["one", "two", "three"]));
    await tick();
    controller.abort();
    expect(calls.every((call) => call.signal.aborted)).toBe(true);
    expect(await synthesis.next()).toBeNull();
  });

  it("drops everything on close, and counts the chunks synthesized ahead that were never taken", async () => {
    const { synthesis, calls } = queue(from(["one", "two", "three"]));
    await tick();
    await synthesis.next();
    expect(synthesis.discardedCount()).toBe(2);
    synthesis.close();
    expect(calls.every((call) => call.signal.aborted)).toBe(true);
    expect(await synthesis.next()).toBeNull();
  });
});
