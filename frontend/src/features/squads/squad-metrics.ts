import type { AcalysAssistant } from "@/types/acalys-assistant";

/**
 * Pre-call cost and latency *estimates* for a squad member.
 *
 * These are derived from the member's configured providers using published
 * per-provider rates, not measured from any call. That distinction is the whole
 * reason this file exists: the canvas previously showed one hard-coded figure on
 * every node, which read as an observed metric while being the same invented
 * number for every assistant. An estimate that visibly changes when you change
 * the model is honest about being an estimate; a constant is not.
 *
 * Nothing here is ever written to a Call record. Real cost and latency come from
 * the runtime after a call ends, and stay null until then.
 */

type Rate = { usdPerMinute: number; latencyMs: number };

/** Falls back on the provider when a specific model isn't listed. */
const TRANSCRIBER_RATES: Record<string, Rate> = {
  deepgram: { usdPerMinute: 0.0059, latencyMs: 100 },
  "assembly-ai": { usdPerMinute: 0.0103, latencyMs: 300 },
  whisper: { usdPerMinute: 0.006, latencyMs: 500 },
  gladia: { usdPerMinute: 0.0079, latencyMs: 250 },
  speechmatics: { usdPerMinute: 0.0087, latencyMs: 200 },
};

const MODEL_RATES: Record<string, Rate> = {
  "gpt-4o": { usdPerMinute: 0.021, latencyMs: 700 },
  "gpt-4.1": { usdPerMinute: 0.024, latencyMs: 800 },
  "gpt-4o-mini": { usdPerMinute: 0.004, latencyMs: 450 },
  "claude-3-5-sonnet": { usdPerMinute: 0.019, latencyMs: 900 },
  "claude-sonnet-4": { usdPerMinute: 0.022, latencyMs: 1100 },
  "claude-opus-4": { usdPerMinute: 0.058, latencyMs: 2000 },
};

const MODEL_PROVIDER_RATES: Record<string, Rate> = {
  openai: { usdPerMinute: 0.02, latencyMs: 700 },
  anthropic: { usdPerMinute: 0.024, latencyMs: 1100 },
  groq: { usdPerMinute: 0.003, latencyMs: 250 },
  together: { usdPerMinute: 0.005, latencyMs: 400 },
  anyscale: { usdPerMinute: 0.005, latencyMs: 400 },
  "custom-llm": { usdPerMinute: 0.01, latencyMs: 800 },
};

const VOICE_RATES: Record<string, Rate> = {
  acalys: { usdPerMinute: 0.008, latencyMs: 250 },
  elevenlabs: { usdPerMinute: 0.024, latencyMs: 300 },
  playht: { usdPerMinute: 0.014, latencyMs: 350 },
  azure: { usdPerMinute: 0.009, latencyMs: 280 },
  cartesia: { usdPerMinute: 0.011, latencyMs: 180 },
  deepgram: { usdPerMinute: 0.0084, latencyMs: 200 },
  openai: { usdPerMinute: 0.015, latencyMs: 400 },
  rime: { usdPerMinute: 0.012, latencyMs: 220 },
  lmnt: { usdPerMinute: 0.01, latencyMs: 240 },
};

/** Platform share: telephony bridging, media routing, recording, storage. */
const HOSTING: Rate = { usdPerMinute: 0.05, latencyMs: 0 };

const UNKNOWN: Rate = { usdPerMinute: 0.01, latencyMs: 300 };

export type MetricSegment = {
  label: string;
  usdPerMinute: number;
  latencyMs: number;
  className: string;
};

export type SquadMemberEstimate = {
  segments: MetricSegment[];
  totalUsdPerMinute: number;
  totalLatencyMs: number;
  costLabel: string;
  latencyLabel: string;
};

/**
 * Sub-cent figures render as "<$0.01" rather than "$0.00".
 *
 * Rounding a real charge down to zero is the kind of small lie that makes a
 * whole cost panel untrustworthy, and it is also just wrong: $0.004/min is not
 * free.
 */
export function formatUsd(amount: number): string {
  if (amount > 0 && amount < 0.01) return "<$0.01";
  return `$${amount.toFixed(2)}`;
}

export function formatLatency(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

/**
 * Resolves the member's effective providers, honouring per-member overrides and
 * squad-wide overrides, then prices them.
 *
 * `overrides` is applied on top of the Assistant because that is the order the
 * runtime would resolve them in: an override that changes the model has to
 * change the estimate too, or the panel would keep quoting the base Assistant
 * while the member actually runs something else.
 */
export function estimateMember(
  assistant: Pick<AcalysAssistant, "transcriber" | "model" | "voice"> | null,
  overrides?: {
    transcriberProvider?: string;
    modelProvider?: string;
    model?: string;
    voiceProvider?: string;
  },
): SquadMemberEstimate {
  const transcriberProvider = overrides?.transcriberProvider ?? assistant?.transcriber?.provider;
  const modelProvider = overrides?.modelProvider ?? assistant?.model?.provider;
  const modelId = overrides?.model ?? assistant?.model?.model;
  const voiceProvider = overrides?.voiceProvider ?? assistant?.voice?.provider;

  const stt = (transcriberProvider && TRANSCRIBER_RATES[transcriberProvider]) || UNKNOWN;
  const llm =
    (modelId && MODEL_RATES[modelId]) ||
    (modelProvider && MODEL_PROVIDER_RATES[modelProvider]) ||
    UNKNOWN;
  const tts = (voiceProvider && VOICE_RATES[voiceProvider]) || UNKNOWN;

  const segments: MetricSegment[] = [
    { label: "STT", ...stt, className: "bg-blue-500" },
    { label: "LLM", ...llm, className: "bg-orange-500" },
    { label: "TTS", ...tts, className: "bg-teal-500" },
    { label: "Hosting", ...HOSTING, className: "bg-purple-500" },
  ];

  const totalUsdPerMinute = segments.reduce((sum, s) => sum + s.usdPerMinute, 0);
  const totalLatencyMs = segments.reduce((sum, s) => sum + s.latencyMs, 0);

  return {
    segments,
    totalUsdPerMinute,
    totalLatencyMs,
    costLabel: `${formatUsd(totalUsdPerMinute)}/min`,
    latencyLabel: formatLatency(totalLatencyMs),
  };
}
