import { TTS as DeepgramTTS } from "@livekit/agents-plugin-deepgram";
import { TTS as ElevenLabsTTS } from "@livekit/agents-plugin-elevenlabs";
import { TTS as OpenAITTS, type TTSVoices } from "@livekit/agents-plugin-openai";
import type { RuntimeAudioFrame, RuntimeVoiceRequest, VoiceAdapter } from "../runtime-adapters.js";
import { deepgramVoiceModelId } from "../../model-catalog/deepgram-voices.js";

const MAX_SYNTHESIS_CHARS = 1_800;

export type ExecutableVoiceProvider = "acalys" | "deepgram" | "elevenlabs" | "openai";

const EXECUTABLE_VOICE_PROVIDERS = new Set<string>(["acalys", "deepgram", "elevenlabs", "openai"]);

/**
 * Narrows a provider name this adapter can actually drive.
 *
 * Needed because a FALLBACK voice comes from customer configuration, and the Assistant schema
 * accepts ten voice providers while three have adapters. A cast would build an adapter that
 * silently synthesized through the wrong engine.
 *
 * Admission refuses an unexecutable fallback long before this runs; this is the boundary that
 * makes that refusal load-bearing rather than merely conventional.
 */
export function assertExecutableVoiceProvider(providerKey: string): ExecutableVoiceProvider {
  if (!EXECUTABLE_VOICE_PROVIDERS.has(providerKey)) {
    throw new Error(`This runtime has no voice adapter for ${providerKey}.`);
  }
  return providerKey as ExecutableVoiceProvider;
}

export class ProviderVoiceAdapter implements VoiceAdapter {
  /**
   * Takes a per-provider secret lookup rather than a bag of keys.
   *
   * The distinction it has to preserve: the managed `acalys` voice is synthesized through
   * Deepgram on ACALYS' OWN account, while a `deepgram` voice uses the organization's key when
   * it brought one. A `{ deepgramApiKey }` field cannot express that -- one value would have to
   * serve both, and whichever way it was set, one of the two would bill the wrong account.
   *
   * It is also the shape that keeps secrets out of anything that serializes this adapter: a
   * function has nothing for `JSON.stringify` to walk into.
   */
  constructor(
    private readonly provider: ExecutableVoiceProvider,
    private readonly credentials: {
      secretForProvider: (providerKey: string) => string;
      managedVoiceModel: string;
    },
  ) {}

  async *synthesize(input: RuntimeVoiceRequest, signal: AbortSignal): AsyncIterable<RuntimeAudioFrame> {
    for (const text of splitForSynthesis(input.text)) {
      if (signal.aborted) return;
      if (this.provider === "openai") {
        const engine = new OpenAITTS({
          apiKey: this.credentials.secretForProvider("openai"),
          model: input.model ?? "gpt-4o-mini-tts",
          voice: input.voiceId as TTSVoices,
          speed: input.speed ?? 1,
        });
        try {
          yield* frames(engine.synthesize(text, undefined, signal), signal);
        } finally {
          await engine.close().catch(() => undefined);
        }
      } else if (this.provider === "elevenlabs") {
        const engine = new ElevenLabsTTS({
          // Always the ORGANIZATION's key. ElevenLabs declares no platform account, so unlike
          // `acalys` there is no Acalys-owned fallback -- a Call reaching here without a
          // customer credential is a Call admission should already have refused.
          apiKey: this.credentials.secretForProvider("elevenlabs"),
          voiceId: input.voiceId,
          ...(input.model === undefined ? {} : { model: input.model }),
          // ElevenLabs offers no 24 kHz PCM. The frames carry their own sample rate, so the
          // runtime resamples rather than this having to match the other engines.
          encoding: "pcm_44100",
          ...(input.speed === undefined
            ? {}
            // ElevenLabs carries speed inside voice settings rather than as a top-level
            // option, and the two similarity/stability values are required alongside it.
            : { voiceSettings: { stability: 0.5, similarity_boost: 0.75, speed: input.speed } }),
        });
        try {
          // This plugin's `synthesize` takes no signal, unlike the other two. An abort
          // therefore stops CONSUMPTION at the first frame boundary rather than cancelling
          // the request in flight; `close()` below tears the connection down. The audible
          // behaviour is the same -- nothing further is emitted -- but the request is not
          // recalled, so a barge-in still costs the characters already sent.
          yield* frames(engine.synthesize(text), signal);
        } finally {
          await engine.close().catch(() => undefined);
        }
      } else {
        // A Deepgram voice is a bare name plus a generation (`thalia` + `aura-2`); Deepgram takes
        // the combined `aura-2-thalia-en`. Anything the table cannot place keeps the old behaviour
        // and is sent as stored, so a voice published before this shape still reaches Deepgram.
        const model = this.provider === "acalys"
          ? this.credentials.managedVoiceModel
          : (deepgramVoiceModelId(input) ?? input.model ?? input.voiceId);
        const engine = new DeepgramTTS({
          // `acalys` resolves to the platform Deepgram account and `deepgram` to the
          // organization's, which is the whole reason this is a lookup and not a field.
          apiKey: this.credentials.secretForProvider(this.provider),
          model,
          encoding: "linear16",
          sampleRate: 24_000,
          ...(input.speed === undefined ? {} : { speed: input.speed }),
        });
        try {
          yield* frames(engine.synthesize(text, undefined, signal), signal);
        } finally {
          await engine.close().catch(() => undefined);
        }
      }
    }
  }
}

async function* frames(stream: AsyncIterable<{ frame: { data: Int16Array; sampleRate: number; channels: number } }>, signal: AbortSignal): AsyncIterable<RuntimeAudioFrame> {
  for await (const event of stream) {
    if (signal.aborted) return;
    const source = new Uint8Array(event.frame.data.buffer, event.frame.data.byteOffset, event.frame.data.byteLength);
    yield { data: source.slice(), sampleRateHz: event.frame.sampleRate, channels: event.frame.channels === 2 ? 2 : 1 };
  }
}

export function splitForSynthesis(text: string): string[] {
  const normalized = text.trim();
  if (!normalized) return [];
  const chunks: string[] = [];
  let remaining = normalized;
  while (remaining.length > MAX_SYNTHESIS_CHARS) {
    const window = remaining.slice(0, MAX_SYNTHESIS_CHARS + 1);
    const boundary = Math.max(window.lastIndexOf(". "), window.lastIndexOf("? "), window.lastIndexOf("! "), window.lastIndexOf("; "), window.lastIndexOf(" "));
    const cut = boundary >= Math.floor(MAX_SYNTHESIS_CHARS * 0.6) ? boundary + 1 : MAX_SYNTHESIS_CHARS;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}
