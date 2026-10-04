/**
 * How an SMS body is encoded on the network and how many segments it takes (provider-neutral).
 *
 * GSM 03.38: a body whose every character is in the GSM-7 default alphabet (or its extension table,
 * which costs two septets: an escape and the character) is sent as GSM-7 -- 160 septets in one
 * segment, 153 per segment when concatenated. Anything else (Devanagari, Gujarati, Tamil, Telugu
 * and the other Indian scripts, most emoji) forces UCS-2 for the whole message -- 70 UTF-16 code
 * units in one segment, 67 when concatenated, and a character outside the Basic Multilingual
 * Plane (an emoji) costs two units and is never split across segments.
 *
 * Never JavaScript's `.length`: that counts UTF-16 code units, which is neither septets nor
 * characters. An estimate of what the network does; a provider's own count, where it reports one,
 * is the bill.
 */

const BASIC = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà",
);
const EXTENSION = new Set("^{}\\[~]|€\f");

export type SmsEncoding = "GSM-7" | "UCS-2";

export type SmsSegmentEstimate = {
  readonly encoding: SmsEncoding;
  /** Septets (GSM-7) or UTF-16 code units (UCS-2) the body occupies. */
  readonly units: number;
  readonly segments: number;
  /** Characters as a reader counts them (Unicode code points). */
  readonly characters: number;
  /** The characters that forced UCS-2, at most a few, for display. */
  readonly nonGsmCharacters: readonly string[];
};

export function smsSegments(body: string): SmsSegmentEstimate {
  const characters = [...body];
  const nonGsm = characters.filter((character) => !BASIC.has(character) && !EXTENSION.has(character));
  if (nonGsm.length === 0) {
    const septets = characters.reduce((total, character) => total + (EXTENSION.has(character) ? 2 : 1), 0);
    return {
      encoding: "GSM-7", units: septets, characters: characters.length, nonGsmCharacters: [],
      segments: septets === 0 ? 1 : septets <= 160 ? 1 : gsmConcatenatedSegments(characters),
    };
  }
  const units = characters.reduce((total, character) => total + character.length, 0);
  return {
    encoding: "UCS-2", units, characters: characters.length, nonGsmCharacters: [...new Set(nonGsm)].slice(0, 5),
    segments: units <= 70 ? 1 : ucs2ConcatenatedSegments(characters),
  };
}

/** 153 septets a segment, and an escape pair never split. */
function gsmConcatenatedSegments(characters: readonly string[]): number {
  let segments = 1;
  let used = 0;
  for (const character of characters) {
    const cost = EXTENSION.has(character) ? 2 : 1;
    if (used + cost > 153) { segments += 1; used = 0; }
    used += cost;
  }
  return segments;
}

/** 67 code units a segment, and a surrogate pair never split. */
function ucs2ConcatenatedSegments(characters: readonly string[]): number {
  let segments = 1;
  let used = 0;
  for (const character of characters) {
    const cost = character.length;
    if (used + cost > 67) { segments += 1; used = 0; }
    used += cost;
  }
  return segments;
}
