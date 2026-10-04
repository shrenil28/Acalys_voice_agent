import { smsKeyword, type SmsKeywordIntent } from "../sms-keywords.js";
import type { RevocationContext, RevocationDetection, RevocationDetector } from "./revocation-detector.js";

/**
 * What an inbound text means to the platform, decided before anything else reads it (SMS phase 2A).
 *
 * The order is fixed: exact system keywords first (STOP, START, HELP and their synonyms), then the
 * conservative free-form detector. Both are deterministic. The result is applied to the consent
 * ledger in the same transaction that records the message, so any later consumer -- a future SMS
 * Assistant included -- only ever sees a text whose opt-out has already taken effect.
 */
export type InboundCommand =
  | { readonly kind: "system_keyword"; readonly intent: SmsKeywordIntent; readonly keyword: string }
  | { readonly kind: "revocation"; readonly detection: RevocationDetection }
  | { readonly kind: "uncertain_revocation"; readonly detection: RevocationDetection }
  | { readonly kind: "none" };

export function classifyInboundText(text: string, detector: RevocationDetector, context: RevocationContext): InboundCommand {
  const keyword = smsKeyword(text);
  if (keyword) return { kind: "system_keyword", intent: keyword.intent, keyword: keyword.keyword };
  const detection = detector.evaluate(text, context);
  if (detection.outcome === "DEFINITE_REVOCATION") return { kind: "revocation", detection };
  if (detection.outcome === "UNCERTAIN") return { kind: "uncertain_revocation", detection };
  return { kind: "none" };
}
