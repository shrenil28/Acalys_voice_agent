import type { NormalizedDeliveryState, NormalizedSmsFailure, SmsFailureCategory } from "../../sms-domain.js";

/**
 * Twilio's message vocabulary, translated into Acalys' normalized one. Only this file knows
 * Twilio's status words and error numbers; the messaging core sees Acalys states and failure
 * codes, with Twilio's number kept as opaque diagnostic text. No carrier TEXT is stored or returned.
 */

/** Twilio `MessageStatus` / send-response `status`, as a normalized delivery state. */
export function twilioDeliveryState(status: string): NormalizedDeliveryState {
  switch (status) {
    case "accepted": case "scheduled": case "queued": case "sending": return "queued";
    case "sent": return "sent";
    case "delivered": case "read": return "delivered";
    case "undelivered": return "undelivered";
    case "failed": case "canceled": return "failed";
    default: return "unknown";
  }
}

/** Twilio error number → Acalys failure code and category. */
const CODES: Readonly<Record<number, { code: string; category: SmsFailureCategory }>> = {
  21610: { code: "recipient_opted_out", category: "destination_refused" },
  21211: { code: "invalid_recipient", category: "invalid_destination" },
  21614: { code: "invalid_recipient", category: "invalid_destination" },
  21612: { code: "recipient_unreachable", category: "destination_refused" },
  21408: { code: "country_not_permitted", category: "provider_rejection" },
  21606: { code: "sender_not_capable", category: "provider_rejection" },
  21659: { code: "sender_not_capable", category: "provider_rejection" },
  21212: { code: "sender_not_capable", category: "provider_rejection" },
  21660: { code: "sender_not_capable", category: "provider_rejection" },
  30032: { code: "sender_not_registered", category: "registration" },
  30034: { code: "sender_not_registered", category: "registration" },
  30003: { code: "recipient_unreachable", category: "destination_refused" },
  30004: { code: "recipient_blocked", category: "destination_refused" },
  30005: { code: "recipient_unreachable", category: "destination_refused" },
  30006: { code: "recipient_unreachable", category: "destination_refused" },
  30007: { code: "carrier_filtered", category: "provider_rejection" },
  30008: { code: "carrier_failed", category: "temporary_provider_failure" },
};

/**
 * A Twilio failure, normalized. `phase` decides the fallback for a code nobody mapped: a refused
 * send is `carrier_refused`, a failed delivery `delivery_failed` -- the codes Acalys returned
 * before phase 1, unchanged. A refused send was not sent, so it is permanent unless Twilio said
 * it was throttled (HTTP 429); a delivery failure is final.
 */
export function twilioFailure(
  code: number | null,
  phase: "send" | "delivery",
  httpStatus?: number,
): NormalizedSmsFailure {
  const known = code !== null ? CODES[code] : undefined;
  const throttled = httpStatus === 429;
  return {
    code: known?.code ?? (phase === "send" ? "carrier_refused" : "delivery_failed"),
    category: known?.category
      ?? (throttled ? "rate_limit" : httpStatus === 401 || httpStatus === 403 ? "authentication" : phase === "send" ? "provider_rejection" : "unknown"),
    ...(code !== null ? { providerCode: String(code) } : {}),
    retryability: throttled ? "retryable" : "permanent",
  };
}
