/**
 * What an inbound text asks for, when it is one of the opt-out keywords.
 *
 * The CTIA and carrier keyword sets that Twilio's own Advanced Opt-Out recognises: a message whose
 * whole text (trimmed, case-insensitive, trailing punctuation ignored) is one of these. Matching
 * the WHOLE message, never a word inside one, is the industry rule: "please don't stop calling"
 * is not an opt-out, and "STOP" is.
 */
export type SmsKeywordIntent = "opt_out" | "opt_in" | "help";

const OPT_OUT = ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "OPTOUT", "REVOKE"];
const OPT_IN = ["START", "YES", "UNSTOP"];
const HELP = ["HELP", "INFO"];

export function smsKeyword(body: string): { intent: SmsKeywordIntent; keyword: string } | null {
  const word = body.trim().replace(/[.!?\s]+$/u, "").replace(/\s+/gu, "").toUpperCase();
  if (OPT_OUT.includes(word)) return { intent: "opt_out", keyword: word };
  if (OPT_IN.includes(word)) return { intent: "opt_in", keyword: word };
  if (HELP.includes(word)) return { intent: "help", keyword: word };
  return null;
}
