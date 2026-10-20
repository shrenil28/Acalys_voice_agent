import type { NormalizedDeliveryState, NormalizedSmsFailure, SmsFailureCategory } from "../../sms-domain.js";

/**
 * Telnyx's message vocabulary, translated into Acalys' normalized one (SMS phase 3B). Only this
 * file knows Telnyx's status words and error numbers; the messaging core sees Acalys states and
 * failure codes, with Telnyx's code kept as opaque diagnostic text. No carrier TEXT (an error's
 * title or detail) is ever read, stored or returned.
 *
 * Sources (retrieved 2026-10-04): the Messaging Error Code Reference
 * (developers.telnyx.com/docs/messaging/messages/error-codes), the Webhooks guide
 * (.../receiving-webhooks) and Advanced Opt-In/Out (.../advanced-opt-in-out). Where the Webhooks
 * guide's short table disagrees with the reference (it lists 40300 as "destination unreachable";
 * the reference and the opt-out guide both say "Blocked due to STOP message"), the reference wins:
 * reading a STOP block as an opt-out fails toward not texting someone, the safe side.
 */

/** A recipient's `to[].status` (send response, `message.sent`, `message.finalized`), normalized. */
export function telnyxDeliveryState(status: string): NormalizedDeliveryState {
  switch (status) {
    case "queued": case "sending": return "queued";
    case "sent": return "sent";
    case "delivered": case "read": return "delivered";
    // Telnyx could not hand it to a carrier: never left.
    case "sending_failed": return "failed";
    // A carrier could not deliver it, or it expired before it could.
    case "delivery_failed": case "expired": return "undelivered";
    // Sent, and no carrier ever confirmed or denied delivery: nothing more is known.
    case "delivery_unconfirmed": return "unknown";
    default: return "unknown";
  }
}

/** Telnyx error number → Acalys failure code, category and whether trying again can help. */
const CODES: Readonly<Record<number, { code: string; category: SmsFailureCategory; retryability: NormalizedSmsFailure["retryability"] }>> = {
  // The recipient said STOP to this messaging profile.
  40300: { code: "recipient_opted_out", category: "destination_refused", retryability: "permanent" },
  40310: { code: "invalid_recipient", category: "invalid_destination", retryability: "permanent" },
  40012: { code: "invalid_recipient", category: "invalid_destination", retryability: "permanent" },
  40001: { code: "recipient_unreachable", category: "destination_refused", retryability: "permanent" },
  40006: { code: "recipient_unreachable", category: "temporary_provider_failure", retryability: "retryable" },
  40008: { code: "carrier_failed", category: "temporary_provider_failure", retryability: "retryable" },
  40004: { code: "carrier_failed", category: "provider_rejection", retryability: "ambiguous" },
  40005: { code: "carrier_failed", category: "temporary_provider_failure", retryability: "ambiguous" },
  40014: { code: "carrier_failed", category: "temporary_provider_failure", retryability: "ambiguous" },
  40002: { code: "carrier_filtered", category: "provider_rejection", retryability: "ambiguous" },
  40003: { code: "carrier_filtered", category: "provider_rejection", retryability: "permanent" },
  40015: { code: "carrier_filtered", category: "provider_rejection", retryability: "permanent" },
  40017: { code: "carrier_filtered", category: "provider_rejection", retryability: "ambiguous" },
  40322: { code: "carrier_filtered", category: "provider_rejection", retryability: "permanent" },
  // Registration: the sender lacks its campaign or verification.
  40010: { code: "sender_not_registered", category: "registration", retryability: "permanent" },
  40019: { code: "sender_not_registered", category: "registration", retryability: "permanent" },
  40329: { code: "sender_not_registered", category: "registration", retryability: "permanent" },
  // The sender cannot send at all as configured.
  40330: { code: "sender_not_capable", category: "provider_rejection", retryability: "permanent" },
  40305: { code: "sender_not_capable", category: "provider_rejection", retryability: "permanent" },
  40013: { code: "sender_not_capable", category: "provider_rejection", retryability: "permanent" },
  40100: { code: "sender_not_capable", category: "provider_rejection", retryability: "permanent" },
  40315: { code: "sender_not_capable", category: "provider_rejection", retryability: "permanent" },
  40320: { code: "sender_not_capable", category: "provider_rejection", retryability: "ambiguous" },
  40312: { code: "sender_not_capable", category: "provider_rejection", retryability: "permanent" },
  40314: { code: "sender_not_capable", category: "provider_rejection", retryability: "permanent" },
  40309: { code: "country_not_permitted", category: "provider_rejection", retryability: "permanent" },
  40331: { code: "country_not_permitted", category: "provider_rejection", retryability: "permanent" },
  // Throughput and spend: nothing wrong with the message, too many of them.
  40011: { code: "carrier_rate_limited", category: "rate_limit", retryability: "retryable" },
  40016: { code: "carrier_rate_limited", category: "rate_limit", retryability: "retryable" },
  40018: { code: "carrier_rate_limited", category: "rate_limit", retryability: "retryable" },
  40318: { code: "carrier_rate_limited", category: "rate_limit", retryability: "retryable" },
  40333: { code: "provider_spend_limit_reached", category: "provider_rejection", retryability: "permanent" },
};

/**
 * A Telnyx failure, normalized. `phase` decides the fallback for a code nobody mapped, the same
 * words the Twilio adapter uses: a refused send is `carrier_refused`, a failed delivery
 * `delivery_failed`. A send refused with HTTP 429 was throttled before anything was accepted.
 */
export function telnyxFailure(code: number | null, phase: "send" | "delivery", httpStatus?: number): NormalizedSmsFailure {
  const known = code !== null ? CODES[code] : undefined;
  const throttled = httpStatus === 429;
  return {
    code: known?.code ?? (phase === "send" ? "carrier_refused" : "delivery_failed"),
    category: known?.category
      ?? (throttled ? "rate_limit" : httpStatus === 401 || httpStatus === 403 ? "authentication" : phase === "send" ? "provider_rejection" : "unknown"),
    ...(code !== null ? { providerCode: String(code) } : {}),
    retryability: known?.retryability ?? (throttled ? "retryable" : "permanent"),
  };
}

/** Telnyx's `autoresponse_type` on an inbound text: what its keyword handling made of it. */
export function telnyxAutoresponseSignal(value: unknown): "opt_out" | "opt_in" | "help" | null {
  if (typeof value !== "string") return null;
  switch (value.toUpperCase()) {
    case "STOP": return "opt_out";
    case "START": return "opt_in";
    case "HELP": return "help";
    default: return null;
  }
}
