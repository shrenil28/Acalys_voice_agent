/**
 * Deepgram's Aura voices, and how an Assistant's voice setting becomes the model id Deepgram takes.
 *
 * An Assistant names a Deepgram voice by its bare name (`thalia`) plus a separate `model`
 * (`aura` | `aura-2`). Deepgram itself takes one combined id, `aura-2-thalia-en`, and the language
 * suffix cannot be derived from the name, so this table records it.
 *
 * The only source is Deepgram's own model list, never another platform's voice list:
 * https://developers.deepgram.com/docs/tts-models (checked 14 September 2026).
 *
 * Stored configuration written before this module keeps working: a voice whose `voiceId` or
 * `model` already holds a documented combined id is used exactly as stored.
 */

export type DeepgramVoiceModel = "aura" | "aura-2";

/** Voice name to language, per model generation. A name is unique within a generation. */
export const DEEPGRAM_VOICES: Readonly<Record<DeepgramVoiceModel, Readonly<Record<string, string>>>> = {
  aura: Object.fromEntries(
    ["asteria", "luna", "stella", "athena", "hera", "orion", "arcas", "perseus", "angus", "orpheus", "helios", "zeus"]
      .map((name) => [name, "en"]),
  ),
  "aura-2": Object.fromEntries([
    ...[
      "amalthea", "andromeda", "apollo", "arcas", "aries", "asteria", "athena", "atlas", "aurora", "callista", "cora",
      "cordelia", "delia", "draco", "electra", "harmonia", "helena", "hera", "hermes", "hyperion", "iris", "janus",
      "juno", "jupiter", "luna", "mars", "minerva", "neptune", "odysseus", "ophelia", "orion", "orpheus", "pandora",
      "phoebe", "pluto", "saturn", "selene", "thalia", "theia", "vesta", "zeus",
    ].map((name) => [name, "en"]),
    ...[
      "sirio", "nestor", "carina", "celeste", "alvaro", "diana", "aquila", "selena", "estrella", "javier", "agustina",
      "antonia", "gloria", "luciano", "olivia", "silvia", "valerio",
    ].map((name) => [name, "es"]),
    ...["beatrix", "daphne", "cornelia", "sander", "hestia", "lars", "roman", "rhea", "leda"].map((name) => [name, "nl"]),
    ...["agathe", "hector"].map((name) => [name, "fr"]),
    ...["elara", "aurelia", "lara", "julius", "fabian", "kara", "viktoria"].map((name) => [name, "de"]),
    ...["melia", "elio", "flavio", "maia", "cinzia", "cesare", "livia", "dionisio", "demetra"].map((name) => [name, "it"]),
    ...["uzume", "ebisu", "fujin", "izanami", "ama"].map((name) => [name, "ja"]),
  ]),
};

/** The model generation used when a voice names none, matching the reference platform's default. */
export const DEFAULT_DEEPGRAM_VOICE_MODEL: DeepgramVoiceModel = "aura-2";

const isDeepgramVoiceModel = (value: string): value is DeepgramVoiceModel => value === "aura" || value === "aura-2";

/** Splits a documented combined id; `undefined` for anything Deepgram does not list. */
export function parseDeepgramVoiceModelId(id: string): { model: DeepgramVoiceModel; voiceId: string; language: string } | undefined {
  const match = /^(aura|aura-2)-([a-z]+)-([a-z]{2})$/.exec(id);
  if (!match) return undefined;
  const [, model, voiceId, language] = match as unknown as [string, DeepgramVoiceModel, string, string];
  return DEEPGRAM_VOICES[model][voiceId] === language ? { model, voiceId, language } : undefined;
}

/**
 * The id Deepgram is asked for, or `undefined` when the setting names no documented voice.
 *
 * - A documented combined id in `model` or `voiceId` (configuration stored before the bare-name
 *   shape) is returned unchanged.
 * - Otherwise `voiceId` is a bare name, and `model` (default `aura-2`) picks the generation.
 */
export function deepgramVoiceModelId(voice: { readonly voiceId: string; readonly model?: string }): string | undefined {
  if (voice.model !== undefined && parseDeepgramVoiceModelId(voice.model)) return voice.model;
  if (parseDeepgramVoiceModelId(voice.voiceId)) return voice.voiceId;
  const model = voice.model ?? DEFAULT_DEEPGRAM_VOICE_MODEL;
  if (!isDeepgramVoiceModel(model)) return undefined;
  const language = DEEPGRAM_VOICES[model][voice.voiceId];
  return language === undefined ? undefined : `${model}-${voice.voiceId}-${language}`;
}
