import { ProviderApi, ProviderApiError, type ProviderApiOptions } from "../http/provider-api.js";

/**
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

export class TwilioMessagingAdapter {
  private readonly api: ProviderApi;

  constructor(private readonly accountSid: string, authToken: string, options: ProviderApiOptions = {}) {
    this.api = new ProviderApi(
      { authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`, "utf8").toString("base64")}` },
      "https://api.twilio.com",
      { timeoutMs: 10_000, ...options },
    );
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
