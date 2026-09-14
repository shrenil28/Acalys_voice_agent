import { ApiError } from "../../common/errors/api-error.js";
import { deepgramVoiceModelId } from "./deepgram-voices.js";
import { modelCatalogFor } from "./model-registry.js";

/**
 * Whether an Assistant's model, transcriber and voice may be PUBLISHED, judged against the model catalogue.
 *
 * Judged here: the model id (M2A), the transcriber's model and language (M2C), and the voice's
 * model plus a Deepgram voice name (M2D), for the primary voice and every fallback. Each is stored
 * the way the provider spells it, so a closed list can be compared directly.
 *
 * Refuses only what is provably wrong:
 * - a list that accepts unlisted values (custom LLM, aggregators, Deepgram's custom-trained models)
 *   always passes;
 * - a provider with no authoritative list (`source: "none"`) passes, because there is nothing to
 *   judge against, and inventing a list would refuse real configurations;
 * - a setting the provider does not take (a `null` list) is not judged;
 * - a provider with no catalogue at all passes here, because the Assistant schema already decides
 *   which providers exist.
 *
 * NOT applied at admission. An already-published version keeps running (decision 1 in
 * `docs/MODEL_LAYER_LEDGER.md`); this gate stops a NEW publish from minting one.
 */

export type ModelCatalogueIssue = {
  readonly field: "model.model";
  readonly provider: string;
  readonly model: string;
};

export function modelCatalogueIssue(model: { readonly provider: string; readonly model: string }): ModelCatalogueIssue | null {
  const catalog = modelCatalogFor(model.provider, "model");
  if (!catalog || catalog.source !== "reference" || !catalog.models || catalog.models.acceptsUnlisted) return null;
  if (catalog.models.values.includes(model.model)) return null;
  return { field: "model.model", provider: model.provider, model: model.model };
}

export function assertModelPublishable(snapshot: { readonly model: { readonly provider: string; readonly model: string } }): void {
  const issue = modelCatalogueIssue(snapshot.model);
  if (!issue) return;
  throw new ApiError(
    422,
    "MODEL_NOT_IN_CATALOG",
    "The Assistant's model is not one this provider offers. Choose a model id from the model catalogue before publishing.",
    {
      ...issue,
      // Where the valid ids are, rather than the ids themselves: OpenAI alone lists over a
      // hundred, and an error body is the wrong place to ship a catalogue.
      catalogue: `/dashboard/v1/catalog/models?kind=model&provider=${encodeURIComponent(issue.provider)}`,
    },
  );
}

export type TranscriberCatalogueIssue = {
  readonly field: "transcriber.model" | "transcriber.language";
  readonly provider: string;
  readonly value: string;
};

export function transcriberCatalogueIssues(transcriber: {
  readonly provider: string;
  readonly model: string;
  readonly language: string;
}): TranscriberCatalogueIssue[] {
  const catalog = modelCatalogFor(transcriber.provider, "transcriber");
  if (!catalog || catalog.source !== "reference") return [];
  const issues: TranscriberCatalogueIssue[] = [];
  const judge = (
    field: TranscriberCatalogueIssue["field"],
    list: { readonly values: readonly string[]; readonly acceptsUnlisted: boolean } | null,
    value: string,
  ) => {
    if (!list || list.acceptsUnlisted || list.values.includes(value)) return;
    issues.push({ field, provider: transcriber.provider, value });
  };
  judge("transcriber.model", catalog.models, transcriber.model);
  judge("transcriber.language", catalog.languages, transcriber.language);
  return issues;
}

export function assertTranscriberPublishable(snapshot: {
  readonly transcriber: { readonly provider: string; readonly model: string; readonly language: string };
}): void {
  const issues = transcriberCatalogueIssues(snapshot.transcriber);
  if (issues.length === 0) return;
  throw new ApiError(
    422,
    "TRANSCRIBER_NOT_IN_CATALOG",
    "The Assistant's transcriber uses a model or language this provider does not offer. Choose values from the model catalogue before publishing.",
    {
      issues,
      catalogue: `/dashboard/v1/catalog/models?kind=transcriber&provider=${encodeURIComponent(snapshot.transcriber.provider)}`,
    },
  );
}

export type VoiceCatalogueIssue = {
  /** `voice.model`, `voice.voiceId`, or the same under `voice.fallbackPlan.voices[i]`. */
  readonly field: string;
  readonly provider: string;
  readonly value: string;
};

type VoiceChoice = { readonly provider: string; readonly voiceId: string; readonly model?: string };

/**
 * Judges one voice: its `model` against the provider's model list, and a Deepgram `voiceId`
 * against Deepgram's own documented voices.
 *
 * Voice ids are otherwise never judged. The reference catalogue's voice lists are another
 * platform's preset names (`burt`, `jennifer`), not the provider's voice ids, so they are not an
 * authority for what a customer's ElevenLabs, PlayHT or Rime account holds -- and a cloned voice
 * id is by definition unlisted anywhere.
 */
function voiceChoiceIssues(voice: VoiceChoice, prefix: string): VoiceCatalogueIssue[] {
  if (voice.provider === "deepgram") {
    // The Deepgram table decides both fields together: a documented combined id, or a bare name
    // the named generation offers.
    if (deepgramVoiceModelId(voice) !== undefined) return [];
    const field = voice.model !== undefined && !["aura", "aura-2"].includes(voice.model) ? `${prefix}.model` : `${prefix}.voiceId`;
    return [{ field, provider: voice.provider, value: field.endsWith(".model") ? voice.model! : voice.voiceId }];
  }
  const catalog = modelCatalogFor(voice.provider, "voice");
  if (voice.model === undefined || !catalog || catalog.source !== "reference") return [];
  const models = catalog.models;
  if (!models || models.acceptsUnlisted || models.values.includes(voice.model)) return [];
  return [{ field: `${prefix}.model`, provider: voice.provider, value: voice.model }];
}

/** Every voice a Call could speak with: the primary, then each fallback in order. */
export function voiceCatalogueIssues(voice: VoiceChoice & {
  readonly fallbackPlan?: { readonly voices: readonly VoiceChoice[] };
}): VoiceCatalogueIssue[] {
  return [
    ...voiceChoiceIssues(voice, "voice"),
    ...(voice.fallbackPlan?.voices ?? []).flatMap((fallback, index) =>
      voiceChoiceIssues(fallback, `voice.fallbackPlan.voices[${index}]`)),
  ];
}

export type ModelParameterIssue = {
  readonly field: "model.temperature" | "model.maxTokens";
  readonly provider: string;
  readonly value: number;
  readonly minimum: number;
  readonly maximum: number;
};

/**
 * Sampling ranges a provider accepts, where they differ from the default below.
 *
 * Anthropic's Messages API documents `temperature` as "Ranges from 0.0 to 1.0"
 * (https://platform.claude.com/docs/en/api/messages). The reference platform allows 0-2 for every
 * provider, which would pass a value Anthropic then rejects on the Call.
 */
const TEMPERATURE_RANGE_BY_PROVIDER: Readonly<Record<string, readonly [number, number]>> = {
  anthropic: [0, 1],
};

/** The reference platform's range for every model provider. */
const DEFAULT_TEMPERATURE_RANGE = [0, 2] as const;

/** The reference platform's `maxTokens` range for every model provider. */
export const MAX_TOKENS_RANGE = [50, 10_000] as const;

/**
 * Judges the model's sampling parameters against the provider's range.
 *
 * Judged at publish, not on save: the Assistant schema stays wide so a stored configuration from
 * before these ranges remains editable, and the publish that would run it names the field, the
 * value and the allowed range.
 */
export function modelParameterIssues(model: {
  readonly provider: string;
  readonly temperature: number;
  readonly maxTokens?: number;
}): ModelParameterIssue[] {
  const issues: ModelParameterIssue[] = [];
  const [minTemperature, maxTemperature] = TEMPERATURE_RANGE_BY_PROVIDER[model.provider] ?? DEFAULT_TEMPERATURE_RANGE;
  if (model.temperature < minTemperature || model.temperature > maxTemperature) {
    issues.push({ field: "model.temperature", provider: model.provider, value: model.temperature, minimum: minTemperature, maximum: maxTemperature });
  }
  const [minTokens, maxTokens] = MAX_TOKENS_RANGE;
  if (model.maxTokens !== undefined && (model.maxTokens < minTokens || model.maxTokens > maxTokens)) {
    issues.push({ field: "model.maxTokens", provider: model.provider, value: model.maxTokens, minimum: minTokens, maximum: maxTokens });
  }
  return issues;
}

export function assertModelParametersPublishable(snapshot: {
  readonly model: { readonly provider: string; readonly temperature: number; readonly maxTokens?: number };
}): void {
  const issues = modelParameterIssues(snapshot.model);
  if (issues.length === 0) return;
  throw new ApiError(
    422,
    "MODEL_PARAMETER_OUT_OF_RANGE",
    "The Assistant's model uses a setting outside the range this provider accepts. Change it before publishing.",
    { issues },
  );
}

/**
 * The publish gates, for a Squad member that is never published: an inline (transient) member.
 *
 * A saved member's configuration passed these gates when its version was published. An inline
 * member's never did, so without this an inline member could run a model, transcriber, voice or
 * sampling setting that no published Assistant is allowed to. Same codes, same details, with the
 * member named -- the member name only, in `details`, never in the message.
 */
export function assertMemberConfigurationPublishable(
  memberName: string,
  snapshot: Parameters<typeof assertModelPublishable>[0]
    & Parameters<typeof assertTranscriberPublishable>[0]
    & Parameters<typeof assertVoicePublishable>[0]
    & Parameters<typeof assertModelParametersPublishable>[0],
): void {
  const gates = [assertModelPublishable, assertTranscriberPublishable, assertVoicePublishable, assertModelParametersPublishable] as const;
  for (const gate of gates) {
    try {
      gate(snapshot);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      throw new ApiError(error.statusCode, error.code, error.message, { ...(error.details ?? {}), member: memberName });
    }
  }
}

export function assertVoicePublishable(snapshot: {
  readonly voice: VoiceChoice & { readonly fallbackPlan?: { readonly voices: readonly VoiceChoice[] } };
}): void {
  const issues = voiceCatalogueIssues(snapshot.voice);
  if (issues.length === 0) return;
  throw new ApiError(
    422,
    "VOICE_NOT_IN_CATALOG",
    "The Assistant's voice uses a model or voice this provider does not offer. Choose a listed model, and for Deepgram a listed voice, before publishing.",
    { issues },
  );
}
