import type { SmsMessageState } from "../../common/db/schema.js";

/**
 * Twilio's message vocabulary, translated into Acalys' own closed one. Twilio's codes are
 * numbers from a published list, so they are kept beside the translation for operators; no
 * carrier TEXT is ever stored or returned.
 */

/** Twilio `MessageStatus` / send-response `status`, as the state of the Acalys row. */
export function smsStateForTwilioStatus(status: string): SmsMessageState | null {
  switch (status) {
    case "accepted": case "scheduled": case "queued": case "sending": return "queued";
    case "sent": return "sent";
    case "delivered": case "read": return "delivered";
    case "undelivered": return "undelivered";
    case "failed": case "canceled": return "failed";
    default: return null;
  }
}

/** Twilio error code → Acalys failure code. Unknown codes fall back to a generic one. */
const CODES: Readonly<Record<number, string>> = {
  21610: "recipient_opted_out",
  21211: "invalid_recipient",
  21614: "invalid_recipient",
  21612: "recipient_unreachable",
  21408: "country_not_permitted",
  21606: "sender_not_capable",
  21659: "sender_not_capable",
  21212: "sender_not_capable",
  21660: "sender_not_capable",
  30032: "sender_not_registered",
  30034: "sender_not_registered",
  30003: "recipient_unreachable",
  30004: "recipient_blocked",
  30005: "recipient_unreachable",
  30006: "recipient_unreachable",
  30007: "carrier_filtered",
  30008: "carrier_failed",
};

export function smsFailureCode(carrierCode: number | null, phase: "send" | "delivery"): string {
  if (carrierCode !== null && CODES[carrierCode]) return CODES[carrierCode]!;
  return phase === "send" ? "carrier_refused" : "delivery_failed";
}
