/**
 * Emergency numbers Acalys refuses to dial, transfer to, forward to or import (T7 slice 3, owner
 * decision 2026-10-02).
 *
 * Acalys is not an emergency-calling service. It carries no caller location, has no PSAP routing,
 * and an AI agent must never be the thing standing between a person and an emergency line. So a
 * destination that is an emergency number is refused everywhere one can enter, with its own code,
 * rather than failing later as a malformed number.
 *
 * ## Exact match, never a prefix
 *
 * A national emergency code is a few digits, and a prefix match on it would swallow real numbers:
 * `+91 11 2…` is a Delhi landline that starts `+91112`, and `+33 1 5…` a Paris one that starts
 * `+3315`. So every rule below is an EXACT match on the whole destination -- `+<country><code>`
 * or the bare code -- and is therefore far shorter than any real subscriber number. The one
 * exception is NANP `+1911…` / `+1933…`: an N11 code is never an area code, so no real NANP
 * number can begin with it.
 *
 * ## Bare codes and SIP users
 *
 * A bare code without a country is refused only for the four that mean "emergency" on mobile
 * networks almost everywhere (112, 911, 999, 000). National codes like 100-102 or 15 are refused
 * only with their country code: bare, they are ordinary PBX extensions (`sip:101@pbx`), and
 * refusing them would break transfers to real desks.
 *
 * The table is Acalys' own, reviewed at certification; a missing entry is a gap to add, and a
 * wrong one can only refuse a destination that is not a real subscriber number.
 */

/** Recognised as emergency on GSM and most fixed networks, with or without a country code. */
export const UNIVERSAL_EMERGENCY_CODES: readonly string[] = ["112", "911", "999", "000"];

/** National emergency short codes, refused as `+<country code><short code>` (and bare when universal). */
export const EMERGENCY_CODES_BY_COUNTRY: Readonly<Record<string, readonly string[]>> = {
  "1": ["911", "933"], // US/Canada (933 = 911 address test line)
  "7": ["112", "101", "102", "103", "104"], // Russia/Kazakhstan
  "20": ["122", "123", "180"], // Egypt
  "27": ["10111", "10177", "112"], // South Africa
  "30": ["112", "100", "166", "199"], // Greece
  "31": ["112"], // Netherlands
  "32": ["112", "100", "101"], // Belgium
  "33": ["112", "15", "17", "18", "114", "115", "119", "191", "196", "197"], // France
  "34": ["112", "091", "092", "061", "062", "080", "085"], // Spain
  "39": ["112", "113", "115", "118"], // Italy
  "41": ["112", "117", "118", "144"], // Switzerland
  "43": ["112", "122", "133", "144"], // Austria
  "44": ["999", "112"], // United Kingdom
  "45": ["112", "114"], // Denmark
  "46": ["112"], // Sweden
  "47": ["110", "112", "113"], // Norway
  "48": ["112", "997", "998", "999"], // Poland
  "49": ["110", "112"], // Germany
  "52": ["911"], // Mexico
  "55": ["190", "192", "193"], // Brazil
  "61": ["000", "112", "106"], // Australia
  "62": ["112", "110", "113", "118", "119"], // Indonesia
  "63": ["911"], // Philippines
  "64": ["111"], // New Zealand
  "65": ["999", "995"], // Singapore
  "66": ["191", "199", "1669"], // Thailand
  "81": ["110", "118", "119"], // Japan
  "82": ["112", "119"], // South Korea
  "86": ["110", "119", "120", "122"], // China
  "91": ["112", "100", "101", "102", "108", "1091", "1098"], // India
  "92": ["15", "115", "1122"], // Pakistan
  "234": ["112", "199"], // Nigeria
  "254": ["999", "112"], // Kenya
  "351": ["112"], // Portugal
  "353": ["112", "999"], // Ireland
  "358": ["112"], // Finland
  "880": ["999"], // Bangladesh
  "966": ["911", "997", "998", "999"], // Saudi Arabia
  "971": ["999", "997", "998"], // United Arab Emirates
};

/** NANP: an N11 or 933 "area code" is never a real one, so the prefix is safe to refuse. */
const NANP_EMERGENCY_PREFIXES: readonly string[] = ["+1911", "+1933"];

const INTERNATIONAL = new Set(
  Object.entries(EMERGENCY_CODES_BY_COUNTRY).flatMap(([country, codes]) => codes.map((code) => `+${country}${code}`)),
);

/**
 * Whether a phone destination, as written, is an emergency number. Accepts E.164, an
 * international-prefix form (`00…`, `011…`) and a bare code; separators are ignored.
 */
export function isEmergencyNumber(raw: string): boolean {
  const compact = raw.trim().replace(/[\s().-]/g, "");
  if (compact === "") return false;
  let international: string | null = null;
  if (compact.startsWith("+")) international = compact;
  else if (/^00[1-9]/.test(compact)) international = `+${compact.slice(2)}`;
  else if (/^011[1-9]/.test(compact)) international = `+${compact.slice(3)}`;
  if (international) {
    if (!/^\+[0-9]+$/.test(international)) return false;
    return INTERNATIONAL.has(international)
      || NANP_EMERGENCY_PREFIXES.some((prefix) => international!.startsWith(prefix))
      || UNIVERSAL_EMERGENCY_CODES.includes(international.slice(1));
  }
  return UNIVERSAL_EMERGENCY_CODES.includes(compact);
}

/**
 * Whether a SIP URI's user part is an emergency number: the same rules, applied to the user
 * (percent-decoded, `tel:`-style visual separators removed). A national code without its country
 * is a PBX extension and is allowed; see the module comment.
 */
export function isEmergencySipUri(uri: string): boolean {
  const match = /^sips?:([^@]+)@/i.exec(uri.trim());
  if (!match) return false;
  let user: string;
  try {
    user = decodeURIComponent(match[1]!);
  } catch {
    return false;
  }
  // A user part may carry URI parameters after `;` (`911;phone-context=…`): the number is before.
  return isEmergencyNumber(user.split(";")[0]!);
}
