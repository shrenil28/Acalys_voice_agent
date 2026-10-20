import { decimalMicros } from "../../../telephony/providers/http/money.js";
import { ProviderApiError, type ProviderApiOptions } from "../../../telephony/providers/http/provider-api.js";
import { ExotelApi } from "../../../telephony/providers/exotel/exotel-api.js";
import type { ExotelCredentials } from "../../../telephony/providers/exotel/exotel-credentials.js";

/**
 * Exotel's SMS API for one account: the HTTP client behind `ExotelSmsProviderAdapter` (SMS phase
 * 4B), on the account's own cluster host (`api.in.exotel.com` for Mumbai), with the same basic-auth
 * key and token the account's voice integration uses.
 *
 * `POST /v1/Accounts/{sid}/Sms/send.json`, form-encoded, one message per request: `From`, `To`,
 * `Body`, `EncodingType`, `SmsType`, `DltEntityId`, `DltTemplateId` and a per-message
 * `StatusCallback` naming Acalys' own message row. `Priority` and `CustomField` are not sent: Acalys
 * has no documented use for them (Exotel reserves `high` priority for OTP, bank and delivery texts,
 * and `CustomField` is an echo, not an idempotency key).
 *
 * Exotel documents no idempotency for sending. The caller commits intent first and never re-sends
 * a request whose outcome is unknown; this client therefore reports "unknown" distinctly from
 * "refused", and never retries anything itself.
 */

export type ExotelSendRequest = {
  readonly from: string;
  readonly to: string;
  readonly body: string;
  readonly encoding: "plain" | "unicode";
  readonly smsType: string;
  readonly dltEntityId: string;
  readonly dltTemplateId: string;
  readonly statusCallback: string | null;
};

export type ExotelSendOutcome =
  | { readonly kind: "accepted"; readonly sid: string; readonly status: string; readonly detailedStatusCode: number | null }
  /** Exotel refused it; nothing was sent. `code` is Exotel's numeric API code, when given. */
  | { readonly kind: "refused"; readonly httpStatus: number; readonly code: number | null }
  /** No answer, a timeout, a 5xx or an answer that cannot be read: it may or may not have been sent. */
  | { readonly kind: "unknown" };

export type ExotelMessageRecord = {
  readonly sid: string;
  readonly to: string | null;
  readonly status: string;
  readonly detailedStatusCode: number | null;
  readonly priceMicros: number | null;
  readonly units: number | null;
};

export type ExotelLookupOutcome =
  | { readonly kind: "found"; readonly record: ExotelMessageRecord }
  /** Exotel has no such message (it answers 200 "No matching results", or 404). */
  | { readonly kind: "absent" }
  | { readonly kind: "unavailable" };

/** Exotel SMS SIDs are opaque; only bounded to what can sit in a URL path and a column. */
export const EXOTEL_SMS_SID = /^[A-Za-z0-9_-]{1,64}$/;

const E164 = /^\+[1-9][0-9]{6,14}$/;

function integer(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  return typeof value === "string" && /^[0-9]{1,9}$/.test(value) ? Number(value) : null;
}

/** The `SMSMessage` object of an Exotel answer, or null when the answer is not one. */
function smsMessage(answer: unknown): Record<string, unknown> | null {
  const message = (answer as { SMSMessage?: unknown } | null)?.SMSMessage;
  return message && typeof message === "object" && !Array.isArray(message) ? message as Record<string, unknown> : null;
}

export function exotelMessageRecord(message: Record<string, unknown>): ExotelMessageRecord | null {
  const sid = typeof message.Sid === "string" && EXOTEL_SMS_SID.test(message.Sid) ? message.Sid : null;
  const status = typeof message.Status === "string" && /^[a-z_-]{1,32}$/i.test(message.Status) ? message.Status : null;
  if (!sid || !status) return null;
  const units = integer(message.SmsUnits ?? message.Units);
  return {
    sid,
    to: typeof message.To === "string" && E164.test(message.To) ? message.To : null,
    status,
    detailedStatusCode: integer(message.DetailedStatusCode),
    priceMicros: message.Price === null || message.Price === undefined ? null : decimalMicros(message.Price),
    units: units !== null && units <= 1000 ? units : null,
  };
}

export class ExotelMessagingClient {
  private readonly api: ExotelApi;

  constructor(credentials: ExotelCredentials, options: ProviderApiOptions = {}) {
    this.api = new ExotelApi(credentials, { timeoutMs: 10_000, ...options });
  }

  async send(input: ExotelSendRequest): Promise<ExotelSendOutcome> {
    // The body exactly as given: a DLT template is matched character for character.
    const form: Array<[string, string]> = [
      ["From", input.from],
      ["To", input.to],
      ["Body", input.body],
      ["EncodingType", input.encoding],
      ["SmsType", input.smsType],
      ["DltEntityId", input.dltEntityId],
      ["DltTemplateId", input.dltTemplateId],
    ];
    if (input.statusCallback) form.push(["StatusCallback", input.statusCallback]);
    let answer: unknown;
    try {
      answer = await this.api.request("POST", this.api.v1("/Sms/send.json"), { form });
    } catch (error) {
      if (error instanceof ProviderApiError && error.status !== null && error.status >= 400) {
        // A 4xx (429 included, sent before anything is accepted) means it was not sent. A 503 with
        // Exotel's throttle code likewise. Any other 5xx or a 408: it may have been.
        if (error.status < 500 && error.status !== 408) return { kind: "refused", httpStatus: error.status, code: error.carrierCode };
        if (error.status === 503 && error.carrierCode === 40405) return { kind: "refused", httpStatus: 503, code: 40405 };
      }
      return { kind: "unknown" };
    }
    const message = smsMessage(answer);
    const record = message ? exotelMessageRecord(message) : null;
    // Accepted with an answer we cannot read is still "it may have been sent".
    if (!record) return { kind: "unknown" };
    return { kind: "accepted", sid: record.sid, status: record.status, detailedStatusCode: record.detailedStatusCode };
  }

  /** Exotel's own record of one message, from `GET /v1/Accounts/{sid}/SMS/Messages/{SmsSid}.json`. */
  async lookup(sid: string): Promise<ExotelLookupOutcome> {
    if (!EXOTEL_SMS_SID.test(sid)) return { kind: "absent" };
    try {
      const message = smsMessage(await this.api.request("GET", this.api.v1(`/SMS/Messages/${encodeURIComponent(sid)}.json`)));
      if (!message) return { kind: "absent" };
      const record = exotelMessageRecord(message);
      // An answer about another message is no answer about this one.
      if (!record || record.sid !== sid) return { kind: "unavailable" };
      return { kind: "found", record };
    } catch (error) {
      if (error instanceof ProviderApiError && error.status === 404) return { kind: "absent" };
      return { kind: "unavailable" };
    }
  }
}
