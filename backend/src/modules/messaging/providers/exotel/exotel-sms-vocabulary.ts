import type { NormalizedDeliveryState, NormalizedSmsFailure, SmsFailureCategory, SmsRegulatoryParameters } from "../../sms-domain.js";

/**
 * Exotel's SMS words, translated once (SMS phase 4B). Only this file knows Exotel's statuses,
 * `DetailedStatusCode`s, API error codes and `SmsType` values; the core sees Acalys states and
 * failure codes, with Exotel's own code kept as opaque diagnostics.
 *
 * Source: developer.exotel.com, "SMS Status Codes" (sms-api/api-reference/status-codes), "Send SMS"
 * (sms-api/api-reference/send-sms) and "SMS Details" (sms-api/api-reference/sms-details),
 * retrieved 2026-10-21. A code not listed there is never guessed at: it is an unknown failure.
 */

/**
 * The `SmsType` Exotel takes for an India DLT category. Exotel documents three: `transactional`
 * (OTP or Service Implicit content), `transactional_opt_in` (Service Explicit) and `promotional`.
 * Government communications have no documented Exotel type, so none is guessed: such a send is
 * refused before it reaches Exotel.
 */
const SMS_TYPE: Readonly<Record<SmsRegulatoryParameters["category"], string | null>> = {
  transactional: "transactional",
  service_implicit: "transactional",
  service_explicit: "transactional_opt_in",
  promotional: "promotional",
  government: null,
};

export function exotelSmsType(category: SmsRegulatoryParameters["category"]): string | null {
  return SMS_TYPE[category] ?? null;
}

const failure = (
  code: string, category: SmsFailureCategory, retryability: NormalizedSmsFailure["retryability"], providerCode: string,
  senderTransportAction?: string,
): NormalizedSmsFailure => ({ code, category, retryability, providerCode, ...(senderTransportAction ? { senderTransportAction } : {}) });

type DetailedRow = {
  readonly state: NormalizedDeliveryState;
  readonly code?: string;
  readonly category?: SmsFailureCategory;
  readonly retryability?: NormalizedSmsFailure["retryability"];
  /** The failure proves the account's configuration of this sender wrong (not its registration). */
  readonly senderTransportAction?: string;
};

/**
 * `DetailedStatusCode` -> Acalys. `sent` is Exotel's submission to the operator (21020) or a
 * delivery to the OPERATOR (20006, final where the handset does not confirm): neither is a
 * delivery to the handset, which only 20005 is. DLT failures (231xx, 2308x, 23281) are permanent:
 * the same text would be refused again. A DND refusal (23005) and a blacklist refusal (23020,
 * "opted out (STOP/DND)") are the network's preference scrubbing, never the recipient's STOP to
 * this organization: `recipient_preference_blocked`, which writes no consent.
 */
const DETAILED: Readonly<Record<number, DetailedRow>> = {
  21010: { state: "queued" },
  21015: { state: "queued" },
  21020: { state: "sent" },
  20005: { state: "delivered" },
  20006: { state: "sent" },
  23005: { state: "failed", code: "recipient_preference_blocked", category: "destination_refused", retryability: "permanent" },
  23020: { state: "failed", code: "recipient_preference_blocked", category: "destination_refused", retryability: "permanent" },
  23010: { state: "failed", code: "invalid_recipient", category: "invalid_destination", retryability: "permanent" },
  23040: { state: "failed", code: "invalid_recipient", category: "invalid_destination", retryability: "permanent" },
  23015: { state: "failed", code: "carrier_filtered", category: "provider_rejection", retryability: "permanent" },
  23030: { state: "failed", code: "route_unavailable", category: "temporary_provider_failure", retryability: "retryable" },
  23035: { state: "undelivered", code: "recipient_unreachable", category: "destination_refused", retryability: "retryable" },
  23050: { state: "undelivered", code: "delivery_expired", category: "destination_refused", retryability: "retryable" },
  23060: { state: "failed", code: "carrier_refused", category: "provider_rejection", retryability: "permanent" },
  23072: { state: "failed", code: "sender_not_registered", category: "registration", retryability: "permanent", senderTransportAction: "sender_id_rejected" },
  24105: { state: "undelivered", code: "handset_error", category: "destination_refused", retryability: "retryable" },
  24110: { state: "failed", code: "carrier_error", category: "temporary_provider_failure", retryability: "retryable" },
  24120: { state: "undelivered", code: "recipient_unreachable", category: "destination_refused", retryability: "retryable" },
  24990: { state: "failed", code: "delivery_failed", category: "unknown", retryability: "ambiguous" },
  24010: { state: "failed", code: "carrier_error", category: "temporary_provider_failure", retryability: "retryable" },
  // India DLT (domestic routes).
  23070: { state: "failed", code: "dlt_message_invalid", category: "registration", retryability: "permanent" },
  23080: { state: "failed", code: "dlt_sender_rejected", category: "registration", retryability: "permanent", senderTransportAction: "dlt_sender_rejected" },
  23081: { state: "failed", code: "dlt_entity_rejected", category: "registration", retryability: "permanent", senderTransportAction: "dlt_entity_rejected" },
  23281: { state: "failed", code: "dlt_entity_rejected", category: "registration", retryability: "permanent", senderTransportAction: "dlt_entity_rejected" },
  23082: { state: "failed", code: "dlt_template_rejected", category: "registration", retryability: "permanent" },
  23181: { state: "failed", code: "dlt_template_rejected", category: "registration", retryability: "permanent" },
  23182: { state: "failed", code: "dlt_template_rejected", category: "registration", retryability: "permanent" },
  23183: { state: "failed", code: "dlt_template_inactive", category: "registration", retryability: "permanent" },
  23184: { state: "failed", code: "dlt_template_blacklisted", category: "registration", retryability: "permanent" },
  23185: { state: "failed", code: "dlt_template_mismatch", category: "registration", retryability: "permanent" },
  23186: { state: "failed", code: "dlt_length_exceeded", category: "registration", retryability: "permanent" },
  23083: { state: "failed", code: "dlt_scrubbing_rejected", category: "registration", retryability: "permanent" },
  23084: { state: "failed", code: "dlt_consent_required", category: "registration", retryability: "permanent" },
};

/** The high-level `Status` alone, for a report without a known detailed code. */
const STATUS: Readonly<Record<string, NormalizedDeliveryState>> = {
  queued: "queued",
  sending: "queued",
  submitted: "sent",
  sent: "sent",
  failed: "failed",
  "failed-dnd": "failed",
  // The two spellings Exotel's own pages use.
  failed_dnd: "failed",
};

export type ExotelDeliveryReading = { readonly state: NormalizedDeliveryState; readonly failure?: NormalizedSmsFailure };

/** One Exotel status report (callback or SMS Details) as an Acalys state and, for a failure, why. */
export function exotelDeliveryReading(status: string, detailedCode: number | null): ExotelDeliveryReading {
  const row = detailedCode !== null ? DETAILED[detailedCode] : undefined;
  const statusState = STATUS[status.toLowerCase()];
  const providerCode = detailedCode !== null ? String(detailedCode) : status.toLowerCase();
  if (status.toLowerCase().startsWith("failed")) {
    // A failure is a failure whatever detail it carries; the detail says why.
    const dnd = status.toLowerCase() !== "failed";
    if (row?.code) return { state: row.state === "undelivered" ? "undelivered" : "failed", failure: failure(row.code, row.category!, row.retryability!, providerCode, row.senderTransportAction) };
    if (dnd) return { state: "failed", failure: failure("recipient_preference_blocked", "destination_refused", "permanent", providerCode) };
    return { state: "failed", failure: failure("delivery_failed", "unknown", "ambiguous", providerCode) };
  }
  if (row && !row.code) {
    // Never let a detail say more than its status: "submitted" with a delivery code is "sent".
    if (statusState === "queued" && row.state !== "queued") return { state: "queued" };
    return { state: row.state };
  }
  return { state: statusState ?? "unknown" };
}

/**
 * An HTTP refusal of a send. Exotel answers 200 only for an accepted message; 4xx means nothing
 * was sent. A 5xx, a timeout or no answer means it may have been (`null`: outcome unknown) --
 * except 503 with API code 40405, Exotel's documented throttle, which refuses before accepting.
 */
export function exotelSendFailure(httpStatus: number, apiCode: number | null): NormalizedSmsFailure | null {
  const code = apiCode !== null ? String(apiCode) : `http_${httpStatus}`;
  if (httpStatus === 503 && apiCode === 40405) return failure("rate_limited", "rate_limit", "retryable", code);
  if (httpStatus >= 500 || httpStatus === 408) return null;
  if (httpStatus === 429) return failure("rate_limited", "rate_limit", "retryable", code);
  if (httpStatus === 401 || apiCode === 34010 || apiCode === 34001) return failure("carrier_credentials_rejected", "authentication", "permanent", code);
  switch (apiCode) {
    case 40001: return failure("carrier_account_unfunded", "provider_rejection", "permanent", code);
    case 40002: return failure("carrier_account_inactive", "authentication", "permanent", code, "account_inactive");
    case 40003: return failure("carrier_account_sms_not_enabled", "provider_rejection", "permanent", code, "account_sms_not_enabled");
    case 40000:
    case 340030: return failure("carrier_account_restricted", "provider_rejection", "permanent", code);
    case 40203: return failure("invalid_recipient", "invalid_destination", "permanent", code);
    case 40204: return failure("provider_category_unsupported", "registration", "permanent", code);
    case 40205:
    case 40210: return failure("sender_not_registered", "registration", "permanent", code, "sender_id_rejected");
    case 40206: return failure("dlt_category_mismatch", "registration", "permanent", code);
    case 40300:
    case 40301: return failure("sender_not_registered", "registration", "permanent", code, "sender_id_rejected");
    case 40200:
    case 40202:
    case 40209: return failure("message_body_invalid", "provider_rejection", "permanent", code);
    default: return failure("carrier_refused", "provider_rejection", "permanent", code);
  }
}
