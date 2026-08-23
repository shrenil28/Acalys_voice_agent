/**
 * The Voice Library catalogue and its four filter vocabularies.
 *
 * The provider list is this menu's own order — first-party first, then the
 * integrations in the order the live menu lists them, with Custom Voice last.
 * It deliberately differs from `VOICE_PROVIDERS` in the assistant's Voice
 * Settings panel, which is a different menu sorted alphabetically and missing
 * the entries below (Microsoft, PlayHT, WellSaid, Custom Voice).
 */

import type { AcalysVoice } from "@/types/acalys-voice";

export const VOICE_LIBRARY_PROVIDERS = [
  "Acalys",
  "Cartesia",
  "xAI",
  "Microsoft",
  "Deepgram",
  "OpenAI",
  "Inworld",
  "MiniMax",
  "Azure",
  "Rime AI",
  "LMNT",
  "PlayHT",
  "Neuphonic",
  "Smallest AI",
  "ElevenLabs",
  "Hume",
  "WellSaid",
  "Custom Voice",
] as const;

export const VOICE_GENDERS = [
  { id: "male", label: "Male" },
  { id: "female", label: "Female" },
] as const;

export const VOICE_ACCENTS = [
  { id: "american", label: "American" },
  { id: "british", label: "British" },
  { id: "canadian", label: "Canadian" },
  { id: "indian-american", label: "Indian american" },
  { id: "latin-american", label: "Latin american" },
] as const;

export const VOICE_SCOPES = [
  { id: "all", label: "All voices" },
  { id: "mine", label: "My voices" },
] as const;

export function accentLabel(id: string): string {
  return VOICE_ACCENTS.find((a) => a.id === id)?.label ?? id;
}

/** The first-party catalogue, in the order the library grid lists it. */
export const VOICES: AcalysVoice[] = [
  { id: "elliot", name: "Elliot", slug: "Elliot", provider: "Acalys", version: "V2", gender: "male", accent: "canadian" },
  { id: "clara", name: "Clara", slug: "Clara", provider: "Acalys", version: "V2", gender: "female", accent: "american" },
  { id: "godfrey", name: "Godfrey", slug: "Godfrey", provider: "Acalys", version: "V2", gender: "male", accent: "american" },
  { id: "layla", name: "Layla", slug: "Layla", provider: "Acalys", version: "V2", gender: "female", accent: "american" },
  { id: "sid", name: "Sid", slug: "Sid", provider: "Acalys", version: "V2", gender: "male", accent: "american" },
  { id: "savannah", name: "Savannah", slug: "Savannah", provider: "Acalys", version: "V2", gender: "female", accent: "american" },
  { id: "nico", name: "Nico", slug: "Nico", provider: "Acalys", version: "V2", gender: "male", accent: "american" },
  { id: "kai", name: "Kai", slug: "Kai", provider: "Acalys", version: "V2", gender: "male", accent: "american" },
  { id: "emma", name: "Emma", slug: "Emma", provider: "Acalys", version: "V2", gender: "female", accent: "american" },
  { id: "sagar", name: "Sagar", slug: "Sagar", provider: "Acalys", version: "V2", gender: "male", accent: "indian-american" },
  { id: "neil", name: "Neil", slug: "Neil", provider: "Acalys", version: "V2", gender: "male", accent: "american" },
  { id: "naina", name: "Naina", slug: "Naina", provider: "Acalys", version: "V2", gender: "female", accent: "indian-american" },
];
