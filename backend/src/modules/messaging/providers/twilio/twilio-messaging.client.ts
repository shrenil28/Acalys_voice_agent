import { ProviderApi, ProviderApiError, type ProviderApiOptions } from "../../../telephony/providers/http/provider-api.js";

/**
 * Twilio's Messages API for one account: the HTTP client behind `TwilioSmsProviderAdapter`.
 *
 * Sending one SMS through a customer's Twilio account (T7 slice 4a).
 *
 * `POST /2010-04-01/Accounts/{sid}/Messages.json` with `To`, `From`, `Body` and a
 * `StatusCallback` that names Acalys' own message row, so delivery reports -- and the Twilio
 * message SID, if this request's answer is lost -- come back to the row they belong to.
 *
 * Twilio has no idempotency key for sending. The caller commits intent first and never re-sends
 * a request whose outcome is unknown; this adapter therefore reports "unknown" distinctly from
 * "refused".
 */

export type TwilioSendOutcome =
  | { readonly kind: "accepted"; readonly sid: string; readonly status: string }
  /** Twilio refused it; nothing was sent. `code` is Twilio's numeric error code, when given. */
  | { readonly kind: "refused"; readonly httpStatus: number; readonly code: number | null }
  /** No answer, a timeout, or a 5xx: it may or may not have been sent. */
  | { readonly kind: "unknown" };

const SID = /^(SM|MM)[0-9a-f]{32}$/;

/** What Twilio says a message cost, once it has priced it. */
export type TwilioPriceOutcome =
  | { readonly kind: "priced"; readonly micros: number; readonly currency: string }
  /** Not priced yet (Twilio prices after the message settles): ask again later. */
  | { readonly kind: "pending" }
  /** The message is not on this account (deleted, or never was): nothing to price. */
  | { readonly kind: "absent" };

/**
 * Twilio's price string ("-0.00790") as non-negative micro-units, without floating point.
 * Twilio writes a charge as a negative number; the sign is dropped, the value rounded half up at
 * the seventh decimal. Anything else is not a price.
 */
export function twilioPriceMicros(price: string): number | null {
  const match = /^-?(\d{1,9})(?:\.(\d{1,12}))?$/.exec(price.trim());
  if (!match) return null;
  const fraction = (match[2] ?? "").padEnd(7, "0");
  const micros = (Number(match[1]) * 1_000_000) + Number(fraction.slice(0, 6)) + (Number(fraction[6]) >= 5 ? 1 : 0);
  return Number.isSafeInteger(micros) ? micros : null;
}

export class TwilioMessagingClient {
  private readonly api: ProviderApi;

  constructor(private readonly accountSid: string, authToken: string, options: ProviderApiOptions = {}) {
    this.api = new ProviderApi(
      { authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`, "utf8").toString("base64")}` },
      "https://api.twilio.com",
      { timeoutMs: 10_000, ...options },
    );
  }

  /** The message's price, from `GET /Messages/{sid}.json`. Unreachable or unexpected: still pending. */
  async price(sid: string): Promise<TwilioPriceOutcome> {
    if (!SID.test(sid)) return { kind: "absent" };
    try {
      const record = await this.api.request(
        "GET", `/2010-04-01/Accounts/${encodeURIComponent(this.accountSid)}/Messages/${sid}.json`,
      ) as { price?: unknown; price_unit?: unknown } | null;
      if (typeof record?.price !== "string" || typeof record.price_unit !== "string" || !/^[A-Z]{3}$/.test(record.price_unit)) {
        return { kind: "pending" };
      }
      const micros = twilioPriceMicros(record.price);
      return micros === null ? { kind: "pending" } : { kind: "priced", micros, currency: record.price_unit };
    } catch (error) {
      if (error instanceof ProviderApiError && error.status === 404) return { kind: "absent" };
      return { kind: "pending" };
    }
  }

  async send(input: { to: string; from: string; body: string; statusCallback: string }): Promise<TwilioSendOutcome> {
    try {
      const answer = await this.api.request(
        "POST",
        `/2010-04-01/Accounts/${encodeURIComponent(this.accountSid)}/Messages.json`,
        { form: { To: input.to, From: input.from, Body: input.body, StatusCallback: input.statusCallback } },
      ) as { sid?: unknown; status?: unknown } | null;
      const sid = typeof answer?.sid === "string" && SID.test(answer.sid) ? answer.sid : null;
      // Accepted with an answer we cannot read is still "it may have been sent".
      if (!sid) return { kind: "unknown" };
      return { kind: "accepted", sid, status: typeof answer?.status === "string" ? answer.status : "queued" };
    } catch (error) {
      // A 4xx (including 429, which Twilio sends before accepting anything) means it was not
      // sent. A 408 is a timeout: it may have been.
      if (error instanceof ProviderApiError && error.status !== null && error.status >= 400 && error.status < 500
        && error.status !== 408) {
        return { kind: "refused", httpStatus: error.status, code: error.carrierCode };
      }
      return { kind: "unknown" };
    }
  }
}
