import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  VOICEMAIL_AUDIO_OUTPUT_RATE_HZ, decodeVoicemailAudio, resample, sniffVoicemailAudio,
} from "../../src/modules/runtime/voicemail/voicemail-audio-decode.js";
import {
  fetchVoicemailAudio, prepareVoicemailAudio, type VoicemailAudioFetchDependencies,
} from "../../src/modules/runtime/voicemail/voicemail-audio-fetch.js";

type WavOptions = { encoding?: number; channels?: number; rateHz?: number; bits?: number; frames?: number; extensible?: boolean };

/** A WAV file with a 440 Hz tone, in whatever encoding a test needs. */
function wav(options: WavOptions = {}): Uint8Array {
  const { encoding = 1, channels = 1, rateHz = 16_000, bits = 16, extensible = false } = options;
  const frames = options.frames ?? rateHz / 2;
  const bytesPerSample = bits / 8;
  const blockAlign = bytesPerSample * channels;
  const fmtSize = extensible ? 40 : 16;
  const dataSize = frames * blockAlign;
  const buffer = new ArrayBuffer(12 + 8 + fmtSize + 8 + dataSize);
  const view = new DataView(buffer);
  const text = (at: number, value: string) => { for (let i = 0; i < value.length; i += 1) view.setUint8(at + i, value.charCodeAt(i)); };
  text(0, "RIFF"); view.setUint32(4, buffer.byteLength - 8, true); text(8, "WAVE");
  text(12, "fmt "); view.setUint32(16, fmtSize, true);
  view.setUint16(20, extensible ? 0xfffe : encoding, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rateHz, true);
  view.setUint32(28, rateHz * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bits, true);
  if (extensible) {
    view.setUint16(36, 22, true);
    view.setUint16(44, encoding, true);
  }
  const data = 20 + fmtSize;
  text(data, "data"); view.setUint32(data + 4, dataSize, true);
  for (let frame = 0; frame < frames; frame += 1) {
    const value = 0.5 * Math.sin((2 * Math.PI * 440 * frame) / rateHz);
    for (let channel = 0; channel < channels; channel += 1) {
      const at = data + 8 + frame * blockAlign + channel * bytesPerSample;
      if (encoding === 3) view.setFloat32(at, value, true);
      else if (encoding === 7) view.setUint8(at, value > 0 ? 0x80 : 0x00);
      else if (bits === 8) view.setUint8(at, Math.round(value * 127 + 128));
      else if (bits === 16) view.setInt16(at, Math.round(value * 32_767), true);
      else if (bits === 24) {
        const scaled = Math.round(value * 8_388_607);
        view.setUint8(at, scaled & 0xff); view.setUint8(at + 1, (scaled >> 8) & 0xff); view.setInt8(at + 2, scaled >> 16);
      } else view.setInt32(at, Math.round(value * 2_147_483_647), true);
    }
  }
  return new Uint8Array(buffer);
}

const peak = (samples: Int16Array) => samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);

describe("voicemail audio decoding", () => {
  it.each([
    ["PCM16 mono 16 kHz", {}],
    ["PCM16 stereo 44.1 kHz", { channels: 2, rateHz: 44_100 }],
    ["PCM8 8 kHz", { bits: 8, rateHz: 8_000 }],
    ["PCM24 48 kHz", { bits: 24, rateHz: 48_000 }],
    ["PCM32", { bits: 32 }],
    ["float32", { encoding: 3, bits: 32 }],
    ["mu-law 8 kHz", { encoding: 7, bits: 8, rateHz: 8_000 }],
    ["WAVE_FORMAT_EXTENSIBLE PCM16", { extensible: true }],
  ] as const)("plays %s as 24 kHz mono PCM16 of the same length", async (_label, options) => {
    const decoded = await decodeVoicemailAudio(wav(options));
    expect(decoded.format).toBe("wav");
    expect(decoded.durationMs).toBeGreaterThanOrEqual(495);
    expect(decoded.durationMs).toBeLessThanOrEqual(505);
    expect(decoded.samples.length).toBeCloseTo(VOICEMAIL_AUDIO_OUTPUT_RATE_HZ / 2, -2);
    expect(peak(decoded.samples)).toBeGreaterThan(8_000);
  });

  it("decodes an MP3", async () => {
    const bytes = new Uint8Array(await readFile(new URL("../fixtures/voicemail/tone-440hz-1s.mp3", import.meta.url)));
    expect(sniffVoicemailAudio(bytes)).toBe("mp3");
    const decoded = await decodeVoicemailAudio(bytes);
    expect(decoded.format).toBe("mp3");
    expect(decoded.durationMs).toBeGreaterThan(900);
    expect(decoded.durationMs).toBeLessThan(1_200);
    // The fixture is ffmpeg's default sine, at an eighth of full scale.
    expect(peak(decoded.samples)).toBeGreaterThan(3_000);
  });

  it("decides the format from the bytes, never a name or header", async () => {
    const html = new TextEncoder().encode("<!doctype html><html><body>audio.mp3</body></html>");
    expect(sniffVoicemailAudio(html)).toBeNull();
    await expect(decodeVoicemailAudio(html)).rejects.toMatchObject({ code: "unsupported_format" });
    // A bare sync word is not an MP3 header: layer, bitrate and rate must be legal too.
    expect(sniffVoicemailAudio(new Uint8Array([0xff, 0xff, 0xff, 0xff]))).toBeNull();
    await expect(decodeVoicemailAudio(new Uint8Array(0))).rejects.toMatchObject({ code: "unsupported_format" });
  });

  it("refuses containers that lie about their contents", async () => {
    const noFmt = wav().slice();
    noFmt.set(new TextEncoder().encode("junk"), 12);
    await expect(decodeVoicemailAudio(noFmt)).rejects.toMatchObject({ code: "malformed_audio" });

    const overlong = wav();
    new DataView(overlong.buffer).setUint32(16, 0x7fff_ffff, true);
    await expect(decodeVoicemailAudio(overlong)).rejects.toMatchObject({ code: "malformed_audio" });

    const badAlign = wav();
    new DataView(badAlign.buffer).setUint16(32, 3, true);
    await expect(decodeVoicemailAudio(badAlign)).rejects.toMatchObject({ code: "malformed_audio" });

    // A data chunk whose declared size overruns the file is clamped, as streaming writers need.
    const truncated = wav().slice(0, 44 + 4_000);
    await expect(decodeVoicemailAudio(truncated)).resolves.toMatchObject({ format: "wav" });

    const garbageMp3 = new Uint8Array(2_000);
    garbageMp3.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
    await expect(decodeVoicemailAudio(garbageMp3)).rejects.toMatchObject({ code: "malformed_audio" });
  });

  it("refuses encodings and rates it does not play", async () => {
    await expect(decodeVoicemailAudio(wav({ encoding: 2, bits: 16 }))).rejects.toMatchObject({ code: "unsupported_encoding" });
    await expect(decodeVoicemailAudio(wav({ channels: 6 }))).rejects.toMatchObject({ code: "unsupported_encoding" });
    await expect(decodeVoicemailAudio(wav({ rateHz: 4_000 }))).rejects.toMatchObject({ code: "unsupported_encoding" });
    await expect(decodeVoicemailAudio(wav({ rateHz: 96_000 }))).rejects.toMatchObject({ code: "unsupported_encoding" });
  });

  it("refuses silence and anything longer than a mailbox takes", async () => {
    const silent = wav();
    silent.fill(0, 44);
    await expect(decodeVoicemailAudio(silent)).rejects.toMatchObject({ code: "silent_or_empty" });
    await expect(decodeVoicemailAudio(wav({ bits: 8, rateHz: 8_000, frames: 8_000 * 121 })))
      .rejects.toMatchObject({ code: "too_long" });
  });

  it("resamples without inventing or dropping time", () => {
    const tone = new Float32Array(8_000).map((_, index) => Math.sin((2 * Math.PI * 300 * index) / 8_000));
    expect(resample(tone, 8_000, 24_000)).toHaveLength(24_000);
    expect(resample(tone, 48_000, 24_000)).toHaveLength(4_000);
    expect(resample(tone, 24_000, 24_000)).toBe(tone);
  });
});

describe("voicemail audio fetching", () => {
  let server: Server;
  let port: number;
  let handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => res.end();
  const requests: string[] = [];
  const resolved: string[] = [];

  /** Public-looking hostnames that the fake resolver pins to the local test server. */
  const deps = (overrides: Partial<VoicemailAudioFetchDependencies> = {}): VoicemailAudioFetchDependencies => ({
    resolve: async (url) => {
      const { hostname } = new URL(url);
      resolved.push(hostname);
      if (hostname.startsWith("private.")) throw new Error("Resolved address 10.0.0.5 is not a public destination.");
      return { hostname, records: [{ address: "127.0.0.1", family: 4 }] };
    },
    request: httpRequest as unknown as VoicemailAudioFetchDependencies["request"],
    timeoutMs: 1_000,
    ...overrides,
  });
  const url = (path: string, host = "audio.example.com") => `https://${host}:${port}${path}`;

  beforeAll(async () => {
    server = createServer((req, res) => { requests.push(`${req.headers.host}${req.url}`); handler(req, res); });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); });

  const body = wav();
  const digest = createHash("sha256").update(body).digest("hex");

  it("fetches, verifies and decodes the recording", async () => {
    handler = (_req, res) => { res.writeHead(200, { "content-type": "audio/wav" }); res.end(body); };
    const prepared = await prepareVoicemailAudio({ url: url("/message.wav"), sha256: digest }, deps());
    expect(prepared).toMatchObject({ ok: true, sha256: digest, audio: { format: "wav" } });
  });

  it("refuses bytes that are not the pinned recording", async () => {
    handler = (_req, res) => { res.writeHead(200, { "content-type": "audio/wav" }); res.end(body); };
    expect(await fetchVoicemailAudio({ url: url("/message.wav"), sha256: "0".repeat(64) }, deps()))
      .toEqual({ ok: false, code: "integrity_mismatch" });
  });

  it("refuses a non-HTTPS, credentialed or private destination before connecting", async () => {
    const before = requests.length;
    expect(await fetchVoicemailAudio({ url: `http://audio.example.com:${port}/m.wav` }, deps())).toEqual({ ok: false, code: "unsafe_destination" });
    expect(await fetchVoicemailAudio({ url: `https://user:pw@audio.example.com:${port}/m.wav` }, deps())).toEqual({ ok: false, code: "unsafe_destination" });
    expect(await fetchVoicemailAudio({ url: "https://169.254.169.254/latest/meta-data" }, deps())).toEqual({ ok: false, code: "unsafe_destination" });
    expect(await fetchVoicemailAudio({ url: url("/m.wav", "private.example.com") }, deps())).toEqual({ ok: false, code: "unsafe_destination" });
    expect(requests.length).toBe(before);
  });

  it("follows a few redirects, re-checking every hop", async () => {
    handler = (req, res) => {
      if (req.url === "/start") { res.writeHead(302, { location: url("/next", "cdn.example.com") }); res.end(); return; }
      if (req.url === "/next") { res.writeHead(301, { location: "/final.wav" }); res.end(); return; }
      if (req.url === "/to-http") { res.writeHead(302, { location: `http://cdn.example.com:${port}/final.wav` }); res.end(); return; }
      if (req.url === "/to-private") { res.writeHead(302, { location: url("/final.wav", "private.example.com") }); res.end(); return; }
      if (req.url === "/to-metadata") { res.writeHead(302, { location: "https://169.254.169.254/" }); res.end(); return; }
      if (req.url === "/loop") { res.writeHead(302, { location: "/loop" }); res.end(); return; }
      res.writeHead(200, { "content-type": "audio/wav" }); res.end(body);
    };
    resolved.length = 0;
    expect(await fetchVoicemailAudio({ url: url("/start") }, deps())).toMatchObject({ ok: true });
    expect(resolved).toEqual(["audio.example.com", "cdn.example.com", "cdn.example.com"]);
    expect(await fetchVoicemailAudio({ url: url("/to-http") }, deps())).toEqual({ ok: false, code: "redirect_refused" });
    expect(await fetchVoicemailAudio({ url: url("/to-private") }, deps())).toEqual({ ok: false, code: "redirect_refused" });
    expect(await fetchVoicemailAudio({ url: url("/to-metadata") }, deps())).toEqual({ ok: false, code: "redirect_refused" });
    expect(await fetchVoicemailAudio({ url: url("/loop") }, deps())).toEqual({ ok: false, code: "too_many_redirects" });
  });

  it("refuses error statuses and non-audio content types", async () => {
    handler = (req, res) => {
      if (req.url === "/missing") { res.writeHead(404); res.end("not found"); return; }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end("<html>login</html>");
    };
    expect(await fetchVoicemailAudio({ url: url("/missing") }, deps())).toEqual({ ok: false, code: "http_status" });
    expect(await fetchVoicemailAudio({ url: url("/page") }, deps())).toEqual({ ok: false, code: "content_type" });
  });

  it("stops reading at the size cap, declared or not", async () => {
    handler = (req, res) => {
      if (req.url === "/declared") { res.writeHead(200, { "content-type": "audio/mpeg", "content-length": "999999999" }); res.end(); return; }
      res.writeHead(200, { "content-type": "audio/mpeg" });
      const chunk = Buffer.alloc(64 * 1024, 1);
      const pump = () => { while (res.write(chunk)); };
      res.on("drain", pump);
      pump();
      req.on("close", () => res.destroy());
    };
    expect(await fetchVoicemailAudio({ url: url("/declared") }, deps({ maxBytes: 100_000 }))).toEqual({ ok: false, code: "too_large" });
    expect(await fetchVoicemailAudio({ url: url("/endless") }, deps({ maxBytes: 100_000 }))).toEqual({ ok: false, code: "too_large" });
  });

  it("gives up at a wall-clock deadline on a trickling server", async () => {
    handler = (req, res) => {
      res.writeHead(200, { "content-type": "audio/wav" });
      const timer = setInterval(() => res.write(Buffer.from([0])), 50);
      req.on("close", () => { clearInterval(timer); res.destroy(); });
    };
    expect(await fetchVoicemailAudio({ url: url("/slow") }, deps({ timeoutMs: 300 }))).toEqual({ ok: false, code: "timeout" });
  });

  it("stops when the call ends", async () => {
    handler = (req, res) => { req.on("close", () => res.destroy()); };
    const controller = new AbortController();
    const pending = fetchVoicemailAudio({ url: url("/hang") }, deps({ timeoutMs: 5_000 }), controller.signal);
    setTimeout(() => controller.abort(), 50);
    expect(await pending).toEqual({ ok: false, code: "timeout" });
  });

  it("reports decode failures as codes, never content", async () => {
    handler = (_req, res) => { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(Buffer.from("not audio at all")); };
    expect(await prepareVoicemailAudio({ url: url("/x") }, deps())).toEqual({ ok: false, code: "unsupported_format" });
  });
});
