import { decimalMicros } from "../../../telephony/providers/http/money.js";
import { ProviderApiError } from "../../../telephony/providers/http/provider-api.js";
import { TelnyxApi, telnyxData, type TelnyxApiOptions } from "../../../telephony/providers/telnyx/telnyx-api.js";

/**
 * Telnyx's Messages API for one account: the HTTP client behind `TelnyxSmsProviderAdapter`
 * (SMS phase 3B).
 *
 * `POST /v2/messages` with `from`, `to`, `text` and a per-message `webhook_url` naming Acalys' own
 * message row, so delivery reports -- and the Telnyx message id, if this request's answer is lost --
 * come back to the row they belong to. `use_profile_webhooks: false` keeps the same reports from
 * also going to the profile's URL.
 *
 * Telnyx documents no idempotency key for sending. The caller commits intent first and never
 * re-sends a request whose outcome is unknown; this client therefore reports "unknown" distinctly
 * from "refused", and never retries anything itself.
 */

export type TelnyxSendOutcome =
  | { readonly kind: "accepted"; readonly id: string; readonly status: string }
  /** Telnyx refused it; nothing was sent. `code` is Telnyx's numeric error code, when given. */
  | { readonly kind: "refused"; readonly httpStatus: number; readonly code: number | null }
  /** No answer, a timeout, a 5xx or an answer that cannot be read: it may or may not have been sent. */
  | { readonly kind: "unknown" };

export type TelnyxPriceOutcome =
  | { readonly kind: "priced"; readonly micros: number; readonly currency: string }
  | { readonly kind: "pending" }
  | { readonly kind: "absent" };

/** Telnyx message ids are UUIDs. */
export const TELNYX_MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TelnyxMessagingClient {
  private readonly api: TelnyxApi;

  constructor(apiKey: string, options: TelnyxApiOptions = {}) {
    this.api = new TelnyxApi(apiKey, { timeoutMs: 10_000, ...options });
  }

  async send(input: { to: string; from: string; text: string; webhookUrl: string | null }): Promise<TelnyxSendOutcome> {
    let answer: unknown;
    try {
      answer = await this.api.request("POST", "/messages", {
        body: {
          from: input.from,
          to: input.to,
          text: input.text,
          type: "SMS",
          ...(input.webhookUrl ? { webhook_url: input.webhookUrl, use_profile_webhooks: false } : {}),
        },
      });
    } catch (error) {
      // A 4xx (including 429, sent before anything is accepted) means it was not sent. A 408 is a
      // timeout: it may have been. A 5xx, a network failure or an unreadable answer: unknown.
      if (error instanceof ProviderApiError && error.status !== null && error.status >= 400 && error.status < 500
        && error.status !== 408) {
        return { kind: "refused", httpStatus: error.status, code: error.carrierCode };
      }
      return { kind: "unknown" };
    }
    const data = telnyxData(answer);
    const id = typeof data?.id === "string" && TELNYX_MESSAGE_ID.test(data.id) ? data.id : null;
    // Accepted with an answer we cannot read is still "it may have been sent".
    if (!id) return { kind: "unknown" };
    const to = Array.isArray(data?.to) ? (data!.to as unknown[])[0] as { status?: unknown } | undefined : undefined;
    return { kind: "accepted", id, status: typeof to?.status === "string" ? to.status : "queued" };
  }

  /** The message's cost, from `GET /v2/messages/{id}`; present once Telnyx has rated it. */
  async price(id: string): Promise<TelnyxPriceOutcome> {
    if (!TELNYX_MESSAGE_ID.test(id)) return { kind: "absent" };
    try {
      const cost = telnyxData(await this.api.request("GET", `/messages/${encodeURIComponent(id)}`))?.cost as
        { amount?: unknown; currency?: unknown } | null | undefined;
      if (!cost || typeof cost.currency !== "string" || !/^[A-Z]{3}$/.test(cost.currency)) return { kind: "pending" };
      const micros = decimalMicros(cost.amount);
      return micros === null ? { kind: "pending" } : { kind: "priced", micros, currency: cost.currency };
    } catch (error) {
      if (error instanceof ProviderApiError && error.status === 404) return { kind: "absent" };
      return { kind: "pending" };
    }
  }
}
