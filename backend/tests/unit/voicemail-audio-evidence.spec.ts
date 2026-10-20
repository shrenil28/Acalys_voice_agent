import { describe, expect, it } from "vitest";
import {
  AudioEvidenceAnalyser,
  toAnalysisSamples,
  type AudioEvidence,
} from "../../src/modules/runtime/voicemail/audio-evidence.js";

/** Deterministic pseudo-random source, so noise is identical on every run. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

type Segment = (t: number, index: number) => number;
const tone = (frequencyHz: number, amplitude = 0.25): Segment => (t) => amplitude * Math.sin(2 * Math.PI * frequencyHz * t);
const silence: Segment = () => 0;
function noise(amplitude: number, seed = 7): Segment {
  const next = rng(seed);
  return () => amplitude * (next() * 2 - 1);
}
/**
 * Speech-like sound: a wandering fundamental with many harmonics, syllable-rate amplitude
 * modulation and breath noise -- broadband and never a steady single pitch.
 */
function speech(seed = 3, rate = 16_000): Segment {
  const next = rng(seed);
  let phase = 0;
  return (t) => {
    // Pitch is integrated sample by sample, as a voice's is; intonation wanders ±25%.
    const f0 = 140 + 30 * Math.sin(2 * Math.PI * 1.7 * t) + 10 * Math.sin(2 * Math.PI * 5.3 * t);
    phase += (2 * Math.PI * f0) / rate;
    let sum = 0;
    for (let harmonic = 1; harmonic <= 18; harmonic += 1) sum += Math.sin(phase * harmonic) / harmonic;
    const syllables = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t);
    return 0.18 * syllables * sum + 0.02 * (next() * 2 - 1);
  };
}

/** Render segments to 16-bit little-endian PCM at `rate`, `channels` interleaved. */
function render(parts: Array<[Segment, number]>, rate = 16_000, channels: 1 | 2 = 1): Uint8Array {
  const total = parts.reduce((sum, [, ms]) => sum + Math.round((rate * ms) / 1_000), 0);
  const out = new DataView(new ArrayBuffer(total * 2 * channels));
  let offset = 0;
  for (const [segment, ms] of parts) {
    const count = Math.round((rate * ms) / 1_000);
    for (let index = 0; index < count; index += 1) {
      const value = Math.max(-1, Math.min(1, segment(index / rate, index)));
      for (let channel = 0; channel < channels; channel += 1) {
        out.setInt16(((offset + index) * channels + channel) * 2, Math.round(value * 32_767), true);
      }
    }
    offset += count;
  }
  return new Uint8Array(out.buffer);
}

/** Feed PCM in 20 ms frames, as the runtime does, and collect the evidence. */
function analyse(pcm: Uint8Array, rate = 16_000, channels: 1 | 2 = 1): AudioEvidence[] {
  const analyser = new AudioEvidenceAnalyser();
  const frameBytes = (rate / 50) * 2 * channels;
  const evidence: AudioEvidence[] = [];
  let atMs = 0;
  for (let offset = 0; offset < pcm.byteLength; offset += frameBytes) {
    const frame = pcm.subarray(offset, Math.min(offset + frameBytes, pcm.byteLength));
    evidence.push(...analyser.push(toAnalysisSamples(frame, rate, channels), atMs));
    atMs += 20;
  }
  evidence.push(...analyser.flush(atMs));
  return evidence;
}

const beeps = (evidence: AudioEvidence[]) => evidence.filter((item) => item.kind === "beep");

describe("voicemail audio evidence", () => {
  it("finds the recording beep after a spoken greeting, at the right time and pitch", () => {
    const evidence = analyse(render([[speech(), 3_000], [silence, 300], [tone(1_000), 400], [silence, 800]]));
    const found = beeps(evidence);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: "beep" });
    const beep = found[0] as Extract<AudioEvidence, { kind: "beep" }>;
    expect(Math.abs(beep.frequencyHz - 1_000)).toBeLessThanOrEqual(25);
    expect(beep.atMs).toBeGreaterThanOrEqual(3_680);
    expect(beep.atMs).toBeLessThanOrEqual(3_760);
    expect(beep.durationMs).toBeGreaterThanOrEqual(360);
  });

  it("never mistakes speech for a beep, and measures how long the speaker kept going", () => {
    const evidence = analyse(render([[speech(11), 5_000], [silence, 600]]));
    expect(beeps(evidence)).toEqual([]);
    const ends = evidence.filter((item): item is Extract<AudioEvidence, { kind: "sound_end" }> => item.kind === "sound_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]!.durationMs).toBeGreaterThanOrEqual(4_800);
  });

  it.each([425, 440, 850, 1_400, 2_000])("recognises a %s Hz beep", (frequencyHz) => {
    expect(beeps(analyse(render([[silence, 200], [tone(frequencyHz), 350], [silence, 400]])))).toHaveLength(1);
  });

  it("accepts 8 kHz mono and 48 kHz stereo input", () => {
    expect(beeps(analyse(render([[tone(1_000), 300], [silence, 300]], 8_000), 8_000))).toHaveLength(1);
    expect(beeps(analyse(render([[tone(1_000), 300], [silence, 300]], 48_000, 2), 48_000, 2))).toHaveLength(1);
  });

  it("rejects tones that are not beeps: a click, a dial tone, a fax whistle", () => {
    expect(beeps(analyse(render([[tone(1_000), 60], [silence, 400]])))).toEqual([]);
    expect(beeps(analyse(render([[tone(425), 4_000], [silence, 400]])))).toEqual([]);
    expect(beeps(analyse(render([[tone(2_100), 3_500], [silence, 400]])))).toEqual([]);
  });

  it("hears a beep through line noise, and no beep in noise alone", () => {
    const noisy = (segment: Segment): Segment => {
      const hiss = noise(0.03, 19);
      return (t, index) => segment(t, index) + hiss(t, index);
    };
    expect(beeps(analyse(render([[noisy(silence), 500], [noisy(tone(1_000)), 400], [noisy(silence), 500]])))).toHaveLength(1);
    expect(beeps(analyse(render([[noise(0.2, 23), 3_000]])))).toEqual([]);
  });

  it("reports each of several beeps", () => {
    expect(beeps(analyse(render([
      [tone(1_000), 250], [silence, 300], [tone(1_000), 250], [silence, 300], [tone(1_400), 250], [silence, 300],
    ])))).toHaveLength(3);
  });

  it("does not take a hummed or sung note for a beep", () => {
    // Sustained vowels and humming are voiced: a steady pitch, but with harmonics carrying a
    // large share of the energy, which a mailbox beep does not have.
    const hum: Segment = (t) => 0.25 * Math.sin(2 * Math.PI * 220 * t) + 0.15 * Math.sin(2 * Math.PI * 440 * t)
      + 0.1 * Math.sin(2 * Math.PI * 660 * t) + 0.06 * Math.sin(2 * Math.PI * 880 * t);
    expect(beeps(analyse(render([[hum, 600], [silence, 300]])))).toEqual([]);
    const vowel: Segment = (t) => 0.3 * Math.sin(2 * Math.PI * 300 * t) + 0.2 * Math.sin(2 * Math.PI * 600 * t)
      + 0.15 * Math.sin(2 * Math.PI * 900 * t) + 0.1 * Math.sin(2 * Math.PI * 1200 * t);
    expect(beeps(analyse(render([[vowel, 800], [silence, 300]])))).toEqual([]);
  });

  it("ignores a quiet tone below the loudness a beep has", () => {
    expect(beeps(analyse(render([[tone(1_000, 0.003), 400], [silence, 300]])))).toEqual([]);
  });
});
