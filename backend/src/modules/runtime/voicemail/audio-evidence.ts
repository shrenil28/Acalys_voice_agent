/**
 * Audio evidence for answering-machine detection, computed from the callee's own PCM.
 *
 * Transport-independent: it reads the frames the runtime already receives for transcription,
 * so it works on any path that carries audio (LiveKit SIP today) rather than depending on a
 * carrier's detector. Two things are measured, per 20 ms analysis window:
 *
 *  - ENERGY: is anyone (or anything) making sound? A voice activity signal with hangover, from
 *    which greeting length and end-of-greeting silence are derived.
 *  - TONALITY: is that sound a single steady pitch? A recording beep is a near-pure tone held
 *    for a few hundred milliseconds; speech and line noise are broadband. The dominant bin of a
 *    Goertzel filter bank over the beep band, relative to the window's total energy, separates
 *    them without an FFT dependency.
 *
 * Everything here is pure and incremental: frames go in, timestamped evidence comes out, and a
 * test can drive it with synthesized audio to the sample.
 */

export const ANALYSIS_RATE_HZ = 8_000;
const WINDOW_MS = 20;
const WINDOW_SAMPLES = (ANALYSIS_RATE_HZ * WINDOW_MS) / 1_000;

/** Beeps observed on real mailboxes fall well inside this band (commonly 425-1400 Hz). */
const TONE_BAND_START_HZ = 300;
const TONE_BAND_END_HZ = 2_400;
const TONE_BAND_STEP_HZ = 25;

export type AudioEvidenceTuning = {
  /** Below this level a window is silence. */
  readonly speechThresholdDbfs: number;
  /** Silence must last this long to end a sound segment (hangover). */
  readonly speechHangoverMs: number;
  /** Share of a window's energy in its strongest tone bin for the window to count as tonal. */
  readonly toneRatio: number;
  /** A tone must hold at least this long, at one pitch, to be a beep. */
  readonly beepMinMs: number;
  /** Anything longer is not a beep (a dial tone, fax or hold tone). */
  readonly beepMaxMs: number;
  /** How far the pitch may wander across the windows of one beep. */
  readonly beepPitchToleranceHz: number;
  /** A beep must be at least this loud. */
  readonly beepMinDbfs: number;
};

export const DEFAULT_AUDIO_TUNING: AudioEvidenceTuning = {
  speechThresholdDbfs: -42,
  speechHangoverMs: 300,
  toneRatio: 0.7,
  beepMinMs: 150,
  beepMaxMs: 2_500,
  beepPitchToleranceHz: 30,
  beepMinDbfs: -38,
};

export type AudioEvidence =
  /** Sound began (speech, music, a beep) at `atMs`. */
  | { readonly kind: "sound_start"; readonly atMs: number }
  /** Sound ended; `durationMs` is how long the segment lasted. */
  | { readonly kind: "sound_end"; readonly atMs: number; readonly durationMs: number }
  /** A steady tone of beep length ended at `atMs`. */
  | { readonly kind: "beep"; readonly atMs: number; readonly frequencyHz: number; readonly durationMs: number };

/** Mono 8 kHz float samples from a 16-bit little-endian PCM frame, any rate, 1 or 2 channels. */
export function toAnalysisSamples(data: Uint8Array, sampleRateHz: number, channels: 1 | 2): Float32Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const frames = Math.floor(data.byteLength / (2 * channels));
  const mono = new Float32Array(frames);
  for (let index = 0; index < frames; index += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      sum += view.getInt16((index * channels + channel) * 2, true) / 32_768;
    }
    mono[index] = sum / channels;
  }
  if (sampleRateHz === ANALYSIS_RATE_HZ) return mono;
  // Linear resampling is ample for energy and tone detection in the voice band.
  const ratio = sampleRateHz / ANALYSIS_RATE_HZ;
  const length = Math.floor(frames / ratio);
  const out = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const position = index * ratio;
    const left = Math.floor(position);
    const right = Math.min(left + 1, frames - 1);
    const fraction = position - left;
    out[index] = (mono[left] ?? 0) * (1 - fraction) + (mono[right] ?? 0) * fraction;
  }
  return out;
}

const TONE_BINS: readonly { frequencyHz: number; coefficient: number }[] = (() => {
  const bins: { frequencyHz: number; coefficient: number }[] = [];
  for (let frequencyHz = TONE_BAND_START_HZ; frequencyHz <= TONE_BAND_END_HZ; frequencyHz += TONE_BAND_STEP_HZ) {
    bins.push({ frequencyHz, coefficient: 2 * Math.cos((2 * Math.PI * frequencyHz) / ANALYSIS_RATE_HZ) });
  }
  return bins;
})();

/** Energy (dBFS) and the strongest tone bin's share of it, for one analysis window. */
export function analyseWindow(samples: Float32Array): { dbfs: number; toneHz: number; toneShare: number } {
  let energy = 0;
  for (const sample of samples) energy += sample * sample;
  const meanSquare = energy / Math.max(1, samples.length);
  const dbfs = meanSquare > 0 ? 10 * Math.log10(meanSquare) : -120;
  if (energy === 0) return { dbfs, toneHz: 0, toneShare: 0 };
  let best = 0;
  let bestHz = 0;
  for (const bin of TONE_BINS) {
    let s1 = 0;
    let s2 = 0;
    for (const sample of samples) {
      const s0 = sample + bin.coefficient * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    const power = s1 * s1 + s2 * s2 - bin.coefficient * s1 * s2;
    if (power > best) {
      best = power;
      bestHz = bin.frequencyHz;
    }
  }
  // Goertzel power of a pure tone over N samples is (N * A / 2)^2 while its energy is N * A^2 / 2;
  // normalising by (N / 2) * energy makes a pure in-bin tone read ~1 and broadband sound read low.
  const toneShare = Math.min(1, best / ((samples.length / 2) * energy));
  return { dbfs, toneHz: bestHz, toneShare };
}

/**
 * Incremental analyser. Feed frames in arrival order with the time (ms since answer) of each
 * frame's first sample; it returns the evidence those frames produced.
 */
export class AudioEvidenceAnalyser {
  private pending: number[] = [];
  private clockMs = 0;
  private soundStartMs: number | null = null;
  private lastSoundMs = 0;
  private tone: { startMs: number; frequencies: number[]; loud: boolean } | null = null;

  constructor(private readonly tuning: AudioEvidenceTuning = DEFAULT_AUDIO_TUNING) {}

  push(samples: Float32Array, atMs: number): AudioEvidence[] {
    if (this.pending.length === 0) this.clockMs = atMs;
    for (const sample of samples) this.pending.push(sample);
    const evidence: AudioEvidence[] = [];
    while (this.pending.length >= WINDOW_SAMPLES) {
      const window = Float32Array.from(this.pending.splice(0, WINDOW_SAMPLES));
      this.consume(window, this.clockMs, evidence);
      this.clockMs += WINDOW_MS;
    }
    return evidence;
  }

  /** Close any open segment at `atMs`, e.g. when monitoring stops. */
  flush(atMs: number): AudioEvidence[] {
    const evidence: AudioEvidence[] = [];
    this.closeTone(atMs, evidence);
    if (this.soundStartMs !== null) {
      evidence.push({ kind: "sound_end", atMs, durationMs: atMs - this.soundStartMs });
      this.soundStartMs = null;
    }
    return evidence;
  }

  private consume(window: Float32Array, atMs: number, evidence: AudioEvidence[]): void {
    const { dbfs, toneHz, toneShare } = analyseWindow(window);
    const sounding = dbfs >= this.tuning.speechThresholdDbfs;

    if (sounding) {
      if (this.soundStartMs === null) {
        this.soundStartMs = atMs;
        evidence.push({ kind: "sound_start", atMs });
      }
      this.lastSoundMs = atMs + WINDOW_MS;
    } else if (this.soundStartMs !== null && atMs - this.lastSoundMs >= this.tuning.speechHangoverMs) {
      evidence.push({ kind: "sound_end", atMs: this.lastSoundMs, durationMs: this.lastSoundMs - this.soundStartMs });
      this.soundStartMs = null;
    }

    const tonal = sounding && toneShare >= this.tuning.toneRatio;
    const samePitch = this.tone !== null
      && Math.abs(toneHz - median(this.tone.frequencies)) <= this.tuning.beepPitchToleranceHz;
    if (tonal && (this.tone === null || samePitch)) {
      this.tone ??= { startMs: atMs, frequencies: [], loud: false };
      this.tone.frequencies.push(toneHz);
      this.tone.loud ||= dbfs >= this.tuning.beepMinDbfs;
      return;
    }
    this.closeTone(atMs, evidence);
    if (tonal) this.tone = { startMs: atMs, frequencies: [toneHz], loud: dbfs >= this.tuning.beepMinDbfs };
  }

  private closeTone(atMs: number, evidence: AudioEvidence[]): void {
    if (!this.tone) return;
    const durationMs = atMs - this.tone.startMs;
    if (this.tone.loud && durationMs >= this.tuning.beepMinMs && durationMs <= this.tuning.beepMaxMs) {
      evidence.push({ kind: "beep", atMs, frequencyHz: median(this.tone.frequencies), durationMs });
    }
    this.tone = null;
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}
