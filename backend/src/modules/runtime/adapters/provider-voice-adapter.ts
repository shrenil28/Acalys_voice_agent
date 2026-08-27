import { TTS as DeepgramTTS } from "@livekit/agents-plugin-deepgram";
import { TTS as OpenAITTS, type TTSVoices } from "@livekit/agents-plugin-openai";
import type { RuntimeAudioFrame, RuntimeVoiceRequest, VoiceAdapter } from "../runtime-adapters.js";

const MAX_SYNTHESIS_CHARS = 1_800;

export type ExecutableVoiceProvider = "acalys" | "deepgram" | "openai";

export class ProviderVoiceAdapter implements VoiceAdapter {
  constructor(
    private readonly provider: ExecutableVoiceProvider,
    private readonly credentials: { deepgramApiKey: string; openaiApiKey: string; managedVoiceModel: string },
  ) {}

  async *synthesize(input: RuntimeVoiceRequest, signal: AbortSignal): AsyncIterable<RuntimeAudioFrame> {
    for (const text of splitForSynthesis(input.text)) {
      if (signal.aborted) return;
      if (this.provider === "openai") {
        const engine = new OpenAITTS({
          apiKey: this.credentials.openaiApiKey,
          model: input.model ?? "gpt-4o-mini-tts",
          voice: input.voiceId as TTSVoices,
          speed: input.speed ?? 1,
        });
        try {
          yield* frames(engine.synthesize(text, undefined, signal), signal);
        } finally {
          await engine.close().catch(() => undefined);
        }
      } else {
        const model = this.provider === "acalys" ? this.credentials.managedVoiceModel : (input.model ?? input.voiceId);
        const engine = new DeepgramTTS({
          apiKey: this.credentials.deepgramApiKey,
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
