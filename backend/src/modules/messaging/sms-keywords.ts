/**
 * What an inbound text asks for, when it is one of the system keywords.
 *
 * The CTIA and carrier keyword sets that Twilio's own Advanced Opt-Out recognises: a message whose
 * WHOLE text is one of these. Matching the whole message, never a word inside one, is the industry
 * rule: "please don't stop calling" is not an opt-out, and "STOP" is. Free-form requests ("stop
 * texting me") are a separate, conservative detector (`compliance/revocation-detector.ts`).
 *
 * Normalized before matching, so the same keyword typed differently is the same keyword: case;
 * full-width and other compatibility forms (NFKC); Unicode spaces and zero-width characters;
 * punctuation, symbols and emoji at either end ("Stop.", "¡STOP!", "STOP 🙏"); spaces, hyphens and
 * underscores inside ("STOP ALL", "OPT-OUT"). Nothing else is removed, so "STOPPING" or "NONSTOP"
 * never match.
 */
export type SmsKeywordIntent = "opt_out" | "opt_in" | "help";

const OPT_OUT = ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "OPTOUT", "REVOKE"];
const OPT_IN = ["START", "YES", "UNSTOP"];
const HELP = ["HELP", "INFO"];

/** The keyword form of a message: what is compared against the lists above. */
export function normalizeKeyword(body: string): string {
  return body.normalize("NFKC")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/gu, "")
    .replace(/^[\s\p{P}\p{S}]+/u, "")
    .replace(/[\s\p{P}\p{S}]+$/u, "")
    .replace(/[\s_-]+/gu, "")
    .toUpperCase();
}

export function smsKeyword(body: string): { intent: SmsKeywordIntent; keyword: string } | null {
  const word = normalizeKeyword(body);
  // Stored as the keyword the list names (`^[A-Z]{2,16}$`), never as what the sender typed.
  if (OPT_OUT.includes(word)) return { intent: "opt_out", keyword: word };
  if (OPT_IN.includes(word)) return { intent: "opt_in", keyword: word };
  if (HELP.includes(word)) return { intent: "help", keyword: word };
  return null;
}
