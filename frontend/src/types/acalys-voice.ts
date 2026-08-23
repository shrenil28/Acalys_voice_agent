/**
 * Voices in the account-wide Voice Library.
 *
 * A voice is read-only catalogue data — the library filters and previews them,
 * it doesn't create them — so there's no draft type here, unlike the stores
 * behind tools, squads, or phone numbers.
 */

export type VoiceGender = "male" | "female";

export type AcalysVoice = {
  id: string;
  name: string;
  /** The provider-side voice id, shown under the name. */
  slug: string;
  provider: string;
  /** Model generation badge, e.g. "V2". */
  version: string;
  gender: VoiceGender;
  /** An `VOICE_ACCENTS` id — the badge renders its uppercased label. */
  accent: string;
  /** Custom/cloned voices belong to the account rather than the public catalogue. */
  owned?: boolean;
};
