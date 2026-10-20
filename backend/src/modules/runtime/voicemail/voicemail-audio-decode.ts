import { MPEGDecoder } from "mpg123-decoder";

/**
 * Prerecorded voicemail audio, decoded to what the realtime output plays: 24 kHz mono PCM16.
 *
 * The bytes come from a customer-named URL, so nothing about them is trusted. The format is
 * decided by magic bytes, never by a header or an extension; every length a container declares
 * is checked against the bytes actually present; and the decoded duration is capped, so a small
 * file that claims or expands to hours cannot exhaust a worker.
 */

export const VOICEMAIL_AUDIO_OUTPUT_RATE_HZ = 24_000;
/** Longer than any mailbox accepts; a message cut off by the mailbox is still a message. */
export const VOICEMAIL_AUDIO_MAX_SECONDS = 120;
const MIN_SOURCE_RATE_HZ = 8_000;
const MAX_SOURCE_RATE_HZ = 48_000;

export type VoicemailAudioFormat = "wav" | "mp3";

export type DecodedVoicemailAudio = {
  readonly format: VoicemailAudioFormat;
  /** Mono PCM16 at `VOICEMAIL_AUDIO_OUTPUT_RATE_HZ`. */
  readonly samples: Int16Array;
  readonly durationMs: number;
};

export type VoicemailAudioDecodeFailure =
  | "unsupported_format" | "malformed_audio" | "unsupported_encoding" | "too_long" | "silent_or_empty";

export class VoicemailAudioDecodeError extends Error {
  constructor(readonly code: VoicemailAudioDecodeFailure) {
    super(`Voicemail audio could not be decoded (${code}).`);
    this.name = "VoicemailAudioDecodeError";
  }
}

/** The container the bytes actually are, or null. */
export function sniffVoicemailAudio(bytes: Uint8Array): VoicemailAudioFormat | null {
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE") return "wav";
  if (bytes.length >= 10 && ascii(bytes, 0, 3) === "ID3") return "mp3";
  // An MPEG audio frame header: 11 sync bits, a real version, layer III, and a legal bitrate
  // and sample-rate index. Checking the whole header, not just the sync, keeps random binary
  // (and text) from being fed to the decoder as "MP3".
  if (bytes.length >= 4 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) {
    const version = (bytes[1]! >> 3) & 0x03;
    const layer = (bytes[1]! >> 1) & 0x03;
    const bitrate = (bytes[2]! >> 4) & 0x0f;
    const rate = (bytes[2]! >> 2) & 0x03;
    if (version !== 0x01 && layer === 0x01 && bitrate !== 0x00 && bitrate !== 0x0f && rate !== 0x03) return "mp3";
  }
  return null;
}

export async function decodeVoicemailAudio(bytes: Uint8Array): Promise<DecodedVoicemailAudio> {
  const format = sniffVoicemailAudio(bytes);
  if (format === "wav") return finish("wav", decodeWav(bytes));
  if (format === "mp3") return finish("mp3", await decodeMp3(bytes));
  throw new VoicemailAudioDecodeError("unsupported_format");
}

type Mono = { samples: Float32Array; rateHz: number };

function finish(format: VoicemailAudioFormat, mono: Mono): DecodedVoicemailAudio {
  if (mono.samples.length === 0) throw new VoicemailAudioDecodeError("silent_or_empty");
  const resampled = resample(mono.samples, mono.rateHz, VOICEMAIL_AUDIO_OUTPUT_RATE_HZ);
  let peak = 0;
  const samples = new Int16Array(resampled.length);
  for (let index = 0; index < resampled.length; index += 1) {
    const value = Math.max(-1, Math.min(1, resampled[index]!));
    peak = Math.max(peak, Math.abs(value));
    samples[index] = Math.round(value * 32_767);
  }
  // Leaving silence on somebody's voicemail is a failure to deliver, not a delivery.
  if (peak < 1e-3) throw new VoicemailAudioDecodeError("silent_or_empty");
  return { format, samples, durationMs: Math.round((samples.length / VOICEMAIL_AUDIO_OUTPUT_RATE_HZ) * 1_000) };
}

/* ------------------------------------------------------------------ WAV */

const WAV_PCM = 1;
const WAV_FLOAT = 3;
const WAV_ALAW = 6;
const WAV_MULAW = 7;
const WAV_EXTENSIBLE = 0xfffe;

function decodeWav(bytes: Uint8Array): Mono {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let fmt: { encoding: number; channels: number; rateHz: number; bits: number; blockAlign: number } | null = null;
  let data: { start: number; length: number } | null = null;
  while (offset + 8 <= bytes.length && !(fmt && data)) {
    const id = ascii(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    // A chunk may not claim more than the file holds -- except `data`, whose declared size a
    // streaming writer often leaves wrong; it is clamped to what is present instead.
    if (id !== "data" && body + size > bytes.length) throw new VoicemailAudioDecodeError("malformed_audio");
    if (id === "fmt ") {
      if (size < 16) throw new VoicemailAudioDecodeError("malformed_audio");
      let encoding = view.getUint16(body, true);
      if (encoding === WAV_EXTENSIBLE) {
        if (size < 40) throw new VoicemailAudioDecodeError("malformed_audio");
        // The sub-format GUID's first two bytes carry the real encoding.
        encoding = view.getUint16(body + 24, true);
      }
      fmt = {
        encoding,
        channels: view.getUint16(body + 2, true),
        rateHz: view.getUint32(body + 4, true),
        blockAlign: view.getUint16(body + 12, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      data = { start: body, length: Math.min(size, bytes.length - body) };
    }
    // Chunks are word-aligned: an odd size carries one pad byte.
    offset = body + size + (size % 2);
  }
  if (!fmt || !data) throw new VoicemailAudioDecodeError("malformed_audio");
  const { encoding, channels, rateHz, bits, blockAlign } = fmt;
  if (channels < 1 || channels > 2 || rateHz < MIN_SOURCE_RATE_HZ || rateHz > MAX_SOURCE_RATE_HZ) {
    throw new VoicemailAudioDecodeError("unsupported_encoding");
  }
  const bytesPerSample = supportedSampleBytes(encoding, bits);
  if (bytesPerSample === null) throw new VoicemailAudioDecodeError("unsupported_encoding");
  if (blockAlign !== bytesPerSample * channels) throw new VoicemailAudioDecodeError("malformed_audio");

  const frames = Math.floor(data.length / blockAlign);
  if (frames / rateHz > VOICEMAIL_AUDIO_MAX_SECONDS) throw new VoicemailAudioDecodeError("too_long");
  const samples = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      sum += readSample(view, data.start + frame * blockAlign + channel * bytesPerSample, encoding, bits);
    }
    samples[frame] = sum / channels;
  }
  return { samples, rateHz };
}

function supportedSampleBytes(encoding: number, bits: number): number | null {
  if (encoding === WAV_PCM && (bits === 8 || bits === 16 || bits === 24 || bits === 32)) return bits / 8;
  if (encoding === WAV_FLOAT && bits === 32) return 4;
  if ((encoding === WAV_MULAW || encoding === WAV_ALAW) && bits === 8) return 1;
  return null;
}

function readSample(view: DataView, at: number, encoding: number, bits: number): number {
  if (encoding === WAV_FLOAT) {
    const value = view.getFloat32(at, true);
    return Number.isFinite(value) ? value : 0;
  }
  if (encoding === WAV_MULAW) return muLaw(view.getUint8(at));
  if (encoding === WAV_ALAW) return aLaw(view.getUint8(at));
  switch (bits) {
    case 8: return (view.getUint8(at) - 128) / 128;
    case 16: return view.getInt16(at, true) / 32_768;
    case 24: {
      const value = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getInt8(at + 2) << 16);
      return value / 8_388_608;
    }
    default: return view.getInt32(at, true) / 2_147_483_648;
  }
}

function muLaw(byte: number): number {
  const value = ~byte & 0xff;
  const sign = value & 0x80;
  const exponent = (value >> 4) & 0x07;
  const mantissa = value & 0x0f;
  const magnitude = (((mantissa << 3) + 0x84) << exponent) - 0x84;
  return (sign ? -magnitude : magnitude) / 32_768;
}

function aLaw(byte: number): number {
  const value = byte ^ 0x55;
  const sign = value & 0x80;
  const exponent = (value >> 4) & 0x07;
  const mantissa = value & 0x0f;
  const magnitude = exponent === 0 ? (mantissa << 4) + 8 : ((mantissa << 4) + 0x108) << (exponent - 1);
  return (sign ? magnitude : -magnitude) / 32_768;
}

/* ------------------------------------------------------------------ MP3 */

/**
 * Decoded in slices, with the duration checked after each: a low-bitrate MP3 expands roughly a
 * hundredfold, so decoding a whole capped-size file first and measuring it afterwards could
 * allocate hundreds of megabytes before refusing it.
 */
const MP3_SLICE_BYTES = 16 * 1024;

async function decodeMp3(bytes: Uint8Array): Promise<Mono> {
  const decoder = new MPEGDecoder();
  try {
    await decoder.ready;
    const parts: Float32Array[] = [];
    let total = 0;
    let rateHz = 0;
    for (let offset = 0; offset < bytes.length; offset += MP3_SLICE_BYTES) {
      const { channelData, samplesDecoded, sampleRate } = decoder.decode(bytes.subarray(offset, offset + MP3_SLICE_BYTES));
      if (!samplesDecoded || channelData.length === 0) continue;
      if (sampleRate < MIN_SOURCE_RATE_HZ || sampleRate > MAX_SOURCE_RATE_HZ || (rateHz !== 0 && sampleRate !== rateHz)) {
        throw new VoicemailAudioDecodeError("unsupported_encoding");
      }
      rateHz = sampleRate;
      total += samplesDecoded;
      if (total / rateHz > VOICEMAIL_AUDIO_MAX_SECONDS) throw new VoicemailAudioDecodeError("too_long");
      const channels = channelData.slice(0, 2);
      const mono = new Float32Array(samplesDecoded);
      for (let index = 0; index < samplesDecoded; index += 1) {
        let sum = 0;
        for (const channel of channels) sum += channel[index] ?? 0;
        mono[index] = sum / channels.length;
      }
      parts.push(mono);
    }
    if (total === 0) throw new VoicemailAudioDecodeError("malformed_audio");
    const samples = new Float32Array(total);
    let at = 0;
    for (const part of parts) {
      samples.set(part, at);
      at += part.length;
    }
    return { samples, rateHz };
  } catch (error) {
    if (error instanceof VoicemailAudioDecodeError) throw error;
    throw new VoicemailAudioDecodeError("malformed_audio");
  } finally {
    decoder.free();
  }
}

/* ------------------------------------------------------------------ resampling */

/**
 * Linear resampling, averaging over the source span first when downsampling so content above
 * the new Nyquist folds into a smoothed value instead of aliasing. The call leaves over an
 * 8 kHz PSTN leg; this is well inside what that can carry.
 */
export function resample(input: Float32Array, fromHz: number, toHz: number): Float32Array {
  if (fromHz === toHz) return input;
  const ratio = fromHz / toHz;
  const length = Math.max(1, Math.floor(input.length / ratio));
  const output = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const position = index * ratio;
    if (ratio > 1) {
      const start = Math.floor(position);
      const end = Math.min(input.length, Math.max(start + 1, Math.floor(position + ratio)));
      let sum = 0;
      for (let at = start; at < end; at += 1) sum += input[at]!;
      output[index] = sum / (end - start);
    } else {
      const left = Math.floor(position);
      const right = Math.min(input.length - 1, left + 1);
      const weight = position - left;
      output[index] = input[left]! * (1 - weight) + input[right]! * weight;
    }
  }
  return output;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let text = "";
  for (let index = offset; index < offset + length; index += 1) text += String.fromCharCode(bytes[index]!);
  return text;
}
