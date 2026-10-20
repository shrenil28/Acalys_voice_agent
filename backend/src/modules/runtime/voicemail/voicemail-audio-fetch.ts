import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import {
  isPublicHttpsUrl, pinnedLookup, resolvePublicHttpsAddresses, type ResolvedPublicHttpsUrl,
} from "../../../common/security/outbound-http.js";
import {
  VoicemailAudioDecodeError, decodeVoicemailAudio, type DecodedVoicemailAudio, type VoicemailAudioDecodeFailure,
} from "./voicemail-audio-decode.js";

/**
 * Fetching a customer's prerecorded voicemail audio, from the runtime worker.
 *
 * Deliberately NOT on the API's request path: an outbound fetch to a customer-named host belongs
 * in a worker, as website knowledge sources already establish. Every property of the fetch is
 * decided here:
 *
 *   - HTTPS only, and every address DNS returns must be public; the connection is pinned to the
 *     address that was checked, so a rebinding answer between check and connect changes nothing.
 *   - Redirects are followed at most `MAX_REDIRECTS` times, and every hop is a new destination
 *     that passes the same checks. A hop to plain HTTP or a private address ends the fetch.
 *   - The declared Content-Type must be an audio type (or the generic binary type storage
 *     services use); the bytes themselves decide the format later.
 *   - The body is capped while it streams, and the deadline is wall-clock for the whole fetch.
 *   - When the Assistant pins a SHA-256, bytes that do not match are refused.
 *
 * Failures are CODES. The URL, the resolved address and response content never appear in one,
 * since they end up in logs and call records.
 */

export const VOICEMAIL_AUDIO_MAX_BYTES = 8 * 1024 * 1024;
export const VOICEMAIL_AUDIO_FETCH_TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 3;

const AUDIO_CONTENT_TYPES = new Set([
  "audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave", "audio/mpeg", "audio/mp3", "audio/mpeg3",
  "audio/x-mpeg-3", "application/octet-stream", "binary/octet-stream",
]);

export type VoicemailAudioSource = { readonly url: string; readonly sha256?: string | undefined };

export type VoicemailAudioFetchFailure =
  | "unsafe_destination" | "redirect_refused" | "too_many_redirects" | "http_status" | "content_type"
  | "too_large" | "timeout" | "transport" | "integrity_mismatch";

export type VoicemailAudioFetchResult =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly sha256: string }
  | { readonly ok: false; readonly code: VoicemailAudioFetchFailure };

export type VoicemailAudioFetchDependencies = {
  /** DNS re-resolution with the public-destination check; injectable for tests only. */
  readonly resolve?: (url: string) => Promise<ResolvedPublicHttpsUrl>;
  /** The request primitive; injectable for tests only. */
  readonly request?: (options: RequestOptions, callback: (response: IncomingMessage) => void) => ReturnType<typeof httpsRequest>;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
};

class FetchFailure extends Error {
  constructor(readonly code: VoicemailAudioFetchFailure) { super(code); }
}

export async function fetchVoicemailAudio(
  source: VoicemailAudioSource,
  dependencies: VoicemailAudioFetchDependencies = {},
  signal?: AbortSignal,
): Promise<VoicemailAudioFetchResult> {
  const resolve = dependencies.resolve ?? resolvePublicHttpsAddresses;
  const request = dependencies.request ?? httpsRequest;
  const maxBytes = dependencies.maxBytes ?? VOICEMAIL_AUDIO_MAX_BYTES;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), dependencies.timeoutMs ?? VOICEMAIL_AUDIO_FETCH_TIMEOUT_MS);
  timer.unref?.();
  const onAbort = () => deadline.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    let url = source.url;
    for (let hop = 0; ; hop += 1) {
      if (!isPublicHttpsUrl(url)) throw new FetchFailure(hop === 0 ? "unsafe_destination" : "redirect_refused");
      let resolved: ResolvedPublicHttpsUrl;
      try {
        resolved = await resolve(url);
      } catch {
        throw new FetchFailure(hop === 0 ? "unsafe_destination" : "redirect_refused");
      }
      if (deadline.signal.aborted) throw new FetchFailure("timeout");
      const response = await open(request, url, resolved, deadline.signal);
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        const location = response.headers.location;
        response.destroy();
        if (!location) throw new FetchFailure("http_status");
        if (hop >= MAX_REDIRECTS) throw new FetchFailure("too_many_redirects");
        try {
          url = new URL(location, url).toString();
        } catch {
          throw new FetchFailure("redirect_refused");
        }
        continue;
      }
      if (status < 200 || status > 299) {
        response.destroy();
        throw new FetchFailure("http_status");
      }
      const declared = (response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      if (declared && !AUDIO_CONTENT_TYPES.has(declared)) {
        response.destroy();
        throw new FetchFailure("content_type");
      }
      const length = Number(response.headers["content-length"]);
      if (Number.isFinite(length) && length > maxBytes) {
        response.destroy();
        throw new FetchFailure("too_large");
      }
      const bytes = await readCapped(response, maxBytes, deadline.signal);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (source.sha256 && !sameDigest(source.sha256, sha256)) throw new FetchFailure("integrity_mismatch");
      return { ok: true, bytes, sha256 };
    }
  } catch (error) {
    if (error instanceof FetchFailure) return { ok: false, code: error.code };
    return { ok: false, code: deadline.signal.aborted ? "timeout" : "transport" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function open(
  request: NonNullable<VoicemailAudioFetchDependencies["request"]>,
  url: string,
  resolved: ResolvedPublicHttpsUrl,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const target = new URL(url);
  const pinned = resolved.records[0]!;
  return new Promise((resolvePromise, reject) => {
    const req = request({
      hostname: resolved.hostname,
      port: target.port ? Number(target.port) : 443,
      path: `${target.pathname}${target.search}`,
      method: "GET",
      headers: { accept: "audio/wav, audio/mpeg;q=0.9, */*;q=0.1", "accept-encoding": "identity" },
      // Pinned to the address checked a moment ago: a fresh lookup could land anywhere.
      lookup: pinnedLookup(pinned.address, pinned.family),
      signal,
    }, resolvePromise);
    req.on("error", () => reject(new FetchFailure(signal.aborted ? "timeout" : "transport")));
    req.end();
  });
}

function readCapped(response: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const fail = (code: VoicemailAudioFetchFailure) => {
      response.destroy();
      reject(new FetchFailure(code));
    };
    if (signal.aborted) {
      fail("timeout");
      return;
    }
    signal.addEventListener("abort", () => fail("timeout"), { once: true });
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      // Stopped the moment it passes the cap, not read to the end and then refused.
      if (size > maxBytes) return fail("too_large");
      chunks.push(chunk);
    });
    response.on("end", () => resolvePromise(new Uint8Array(Buffer.concat(chunks))));
    response.on("error", () => fail(signal.aborted ? "timeout" : "transport"));
  });
}

function sameDigest(expected: string, actual: string): boolean {
  const left = Buffer.from(expected.toLowerCase(), "utf8");
  const right = Buffer.from(actual, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export type PreparedVoicemailAudio =
  | { readonly ok: true; readonly audio: DecodedVoicemailAudio; readonly sha256: string }
  | { readonly ok: false; readonly code: VoicemailAudioFetchFailure | VoicemailAudioDecodeFailure };

/** Fetched and decoded, ready to play; or the one code that says why not. */
export async function prepareVoicemailAudio(
  source: VoicemailAudioSource,
  dependencies: VoicemailAudioFetchDependencies = {},
  signal?: AbortSignal,
): Promise<PreparedVoicemailAudio> {
  const fetched = await fetchVoicemailAudio(source, dependencies, signal);
  if (!fetched.ok) return fetched;
  try {
    return { ok: true, audio: await decodeVoicemailAudio(fetched.bytes), sha256: fetched.sha256 };
  } catch (error) {
    return { ok: false, code: error instanceof VoicemailAudioDecodeError ? error.code : "malformed_audio" };
  }
}
