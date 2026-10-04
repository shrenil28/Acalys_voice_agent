/**
 * Free-form revocation: "stop texting me" said in words rather than as the keyword STOP (SMS
 * phase 2A).
 *
 * Deliberately deterministic and conservative. No model sits in the opt-out path: a definite
 * revocation is a whole message that is, give or take politeness, one of a short list of plain
 * requests to stop. Anything that merely mentions stopping ("please stop by tomorrow", "my bus
 * stop changed", "don't stop sending reminders") is not one. Text that looks like it might be one
 * but is not plainly so is `UNCERTAIN`: recorded for review, never acted on, never a resubscription.
 *
 * English only, and not a claim of completeness: a recipient can always text STOP, which is
 * matched exactly and in any case (see `sms-keywords.ts`).
 */

export type RevocationOutcome = "DEFINITE_SYSTEM_KEYWORD" | "DEFINITE_REVOCATION" | "NOT_REVOCATION" | "UNCERTAIN";

export type RevocationContext = {
  readonly channel: "sms";
};

export type RevocationDetection = {
  readonly outcome: RevocationOutcome;
  /** Which rule decided, for review; never the message text. */
  readonly rule: string | null;
  readonly detector: { readonly id: string; readonly version: string };
};

export interface RevocationDetector {
  readonly id: string;
  readonly version: string;
  evaluate(text: string, context: RevocationContext): RevocationDetection;
}

/** Longer messages are never read as a definite revocation: they need a person, not a pattern. */
const MAX_DEFINITE_LENGTH = 160;

const POLITE_PREFIX = String.raw`(?:(?:please|pls|plz|kindly|hey|hi|hello|ok|okay)[,\s]+)*`;
const POLITE_SUFFIX = String.raw`(?:[,\s]+(?:please|pls|plz|thanks|thank you|thx|now|immediately|right now|asap|anymore|any more|again|ever again))*`;
const ME = String.raw`(?:me|this number|my number)`;
const TEXTS = String.raw`(?:texts?|text messages?|messages?|sms(?:es)?|txts?)`;

/** Whole-message requests to stop texting. Each is anchored: the request must be the whole message. */
const DEFINITE: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  { rule: "stop_texting_me", pattern: new RegExp(String.raw`^${POLITE_PREFIX}stop (?:texting|messaging|txting|contacting|sending ${TEXTS} to|sending ${ME} ${TEXTS}|sending ${TEXTS})(?: ${ME})?${POLITE_SUFFIX}$`) },
  { rule: "do_not_text_me", pattern: new RegExp(String.raw`^${POLITE_PREFIX}(?:do not|don't|dont|never) (?:text|message|txt|sms|contact) ${ME}(?: again| anymore| any more| ever again)?${POLITE_SUFFIX}$`) },
  { rule: "unsubscribe_me", pattern: new RegExp(String.raw`^${POLITE_PREFIX}(?:unsubscribe|opt out|opt-out|optout)(?: ${ME})?(?: from (?:this|these|your|the|all) (?:list|${TEXTS}|text list|sms list))?${POLITE_SUFFIX}$`) },
  { rule: "remove_me", pattern: new RegExp(String.raw`^${POLITE_PREFIX}(?:remove|take) ${ME} (?:from|off) (?:(?:this|these|your|the|all|of your) )?(?:list|${TEXTS}|text list|sms list|texting list|contact list)${POLITE_SUFFIX}$`) },
  { rule: "no_more_texts", pattern: new RegExp(String.raw`^${POLITE_PREFIX}no more ${TEXTS}${POLITE_SUFFIX}$`) },
  { rule: "want_to_opt_out", pattern: new RegExp(String.raw`^${POLITE_PREFIX}i (?:want|would like|wish|need) to (?:unsubscribe|opt out|stop (?:receiving|getting) ${TEXTS}|stop these ${TEXTS})${POLITE_SUFFIX}$`) },
];

/** Signals that a longer or unclear message may be a revocation; never enough to act on. */
const UNCERTAIN: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  { rule: "mentions_unsubscribe", pattern: /\b(?:unsubscribe|opt[- ]?out)\b/ },
  { rule: "mentions_stop_texting", pattern: /\bstop (?:texting|messaging|txting|contacting|sending (?:me )?(?:texts?|messages?))\b/ },
  { rule: "mentions_do_not_text", pattern: /\b(?:do not|don't|dont|never) (?:text|message|txt|contact) (?:me|this number|my number)\b/ },
  { rule: "mentions_remove_me", pattern: /\b(?:remove|take) (?:me|this number|my number) (?:from|off)\b/ },
  { rule: "mentions_no_more_texts", pattern: /\bno more (?:texts?|messages?)\b/ },
];

/** The keyword STOP written in capitals inside a longer message ("what happens if I text STOP?"). */
const UPPERCASE_STOP = /(?:^|[^A-Za-z])STOP(?:[^A-Za-z]|$)/;

/** Lowercase, compatibility-folded, typographic apostrophes and Unicode spaces made plain, edges trimmed. */
export function normalizeFreeText(text: string): string {
  return text.normalize("NFKC")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/gu, "")
    .replace(/[\u2018\u2019\u02BC\u0060\u00B4]/gu, "'")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/^[\s\p{P}\p{S}]+/u, "")
    .replace(/[\s\p{P}\p{S}]+$/u, "")
    .replace(/'(?=[^a-z]|$)/gu, "");
}

export class ConservativeRevocationDetector implements RevocationDetector {
  readonly id = "conservative-en";
  readonly version = "1";

  evaluate(text: string, _context: RevocationContext): RevocationDetection {
    const detector = { id: this.id, version: this.version };
    const normalized = normalizeFreeText(text);
    if (normalized === "") return { outcome: "NOT_REVOCATION", rule: null, detector };
    if (normalized.length <= MAX_DEFINITE_LENGTH) {
      const definite = DEFINITE.find(({ pattern }) => pattern.test(normalized));
      if (definite) return { outcome: "DEFINITE_REVOCATION", rule: definite.rule, detector };
    }
    const uncertain = UNCERTAIN.find(({ pattern }) => pattern.test(normalized));
    if (uncertain) return { outcome: "UNCERTAIN", rule: uncertain.rule, detector };
    if (UPPERCASE_STOP.test(text.normalize("NFKC"))) return { outcome: "UNCERTAIN", rule: "mentions_keyword_stop", detector };
    return { outcome: "NOT_REVOCATION", rule: null, detector };
  }
}
