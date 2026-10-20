import type { CarrierCallFactsPort, CarrierCallLookup } from "../carrier-call-facts.port.js";
import { decimalMicros } from "../http/money.js";
import { ProviderApiError, type ProviderApiOptions } from "../http/provider-api.js";
import { VobizApi } from "./vobiz-api.js";
import type { VobizCredentials } from "./vobiz-credentials.js";
import { normalizeVobizHangupCause, vobizE164 } from "./vobiz-webhook.adapter.js";

/**
 * A call as Vobiz's live-call API describes it (`GET Call/{uuid}/?status=live`). Account-scoped:
 * a call Vobiz returns here is a call on THIS account, which is what makes it confirmation of a
 * callback whose body Vobiz does not sign.
 */
export type VobizLiveCall = {
  readonly direction: "inbound" | "outbound" | "other";
  readonly from: string | null;
  readonly to: string | null;
  readonly status: string;
};

export type VobizLiveCallLookup =
  | { readonly kind: "live"; readonly call: VobizLiveCall }
  /** No live call by that id on this account: it ended, or it never existed. */
  | { readonly kind: "not_live" }
  | { readonly kind: "unavailable" };

/** What the callback claims, held against what the API says. Every mismatch is a refusal. */
export function vobizLiveCallMatches(call: VobizLiveCall, claimed: { to: string; from: string }): boolean {
  if (call.direction !== "inbound" || call.to === null || call.to !== claimed.to) return false;
  // A withheld caller is empty on both sides; a caller Vobiz did name must be the one claimed.
  return (call.from ?? "") === claimed.from;
}

export class VobizCallsApi {
  private readonly api: VobizApi;

  constructor(credentials: VobizCredentials, options: ProviderApiOptions = {}) {
    this.api = new VobizApi(credentials, options);
  }

  async liveCall(providerCallId: string): Promise<VobizLiveCallLookup> {
    let body: unknown;
    try {
      body = await this.api.request("GET", this.api.account(`/Call/${encodeURIComponent(providerCallId)}/`), {
        query: { status: "live" },
      });
    } catch (error) {
      return error instanceof ProviderApiError && error.status === 404 ? { kind: "not_live" } : { kind: "unavailable" };
    }
    const record = body !== null && typeof body === "object" ? body as Record<string, unknown> : null;
    if (!record) return { kind: "unavailable" };
    // The record must be about the call asked for; anything else is not an answer.
    if (typeof record.call_uuid === "string" && record.call_uuid !== providerCallId) return { kind: "unavailable" };
    const direction = record.direction === "inbound" || record.direction === "outbound" ? record.direction : "other";
    return {
      kind: "live",
      call: {
        direction,
        from: typeof record.from === "string" ? vobizE164(record.from) : null,
        to: typeof record.to === "string" ? vobizE164(record.to) : null,
        status: typeof record.call_status === "string" ? record.call_status : "",
      },
    };
  }
}

/** A JSON number or decimal string as millionths; binary floats are fixed to six places first. */
function amountMicros(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? decimalMicros(value.toFixed(6)) : null;
  return decimalMicros(value);
}

/**
 * A Vobiz call's record (`GET cdr/{uuid}`): how it ended and what it cost. A CDR exists only once
 * the call has ended, so a record found is final -- including a price of zero. Vobiz bills in the
 * account's currency (INR for Indian accounts), which the record names.
 */
export class VobizCallFactsAdapter implements CarrierCallFactsPort {
  private readonly api: VobizApi;

  constructor(credentials: VobizCredentials, options: ProviderApiOptions = {}) {
    this.api = new VobizApi(credentials, options);
  }

  async lookup(providerCallId: string): Promise<CarrierCallLookup> {
    let body: unknown;
    try {
      body = await this.api.request("GET", this.api.account(`/cdr/${encodeURIComponent(providerCallId)}`));
    } catch (error) {
      const status = error instanceof ProviderApiError ? error.status : null;
      // The record appears only after the call ends and can lag: retried, never final.
      if (status === 404) return { kind: "unavailable", permanent: false };
      return { kind: "unavailable", permanent: status === 401 || status === 403 };
    }
    const data = body !== null && typeof body === "object" ? (body as { data?: unknown }).data : null;
    const record = data !== null && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
    if (!record) return { kind: "unavailable", permanent: false };
    if (typeof record.uuid === "string" && record.uuid !== providerCallId) return { kind: "unavailable", permanent: false };

    const billed = typeof record.billsec === "number" && Number.isInteger(record.billsec) && record.billsec >= 0 ? record.billsec : null;
    const cause = typeof record.hangup_cause === "string" ? record.hangup_cause : "";
    let status = normalizeVobizHangupCause(cause).status;
    // A cause Vobiz adds later still ended a call; whether it was answered is in the record.
    if (status === "other") status = typeof record.answer_time === "string" && record.answer_time !== "" ? "completed" : "failed";
    const micros = amountMicros(record.total_cost);
    const currency = typeof record.currency === "string" && /^[A-Z]{3}$/.test(record.currency) ? record.currency : null;
    return {
      kind: "found",
      record: {
        status,
        durationSeconds: billed,
        answeredBy: null,
        price: micros === null || currency === null ? null : { micros, currency },
      },
    };
  }
}
