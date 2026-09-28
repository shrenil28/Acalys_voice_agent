import type { CarrierCallFactsPort, CarrierCallLookup } from "../carrier-call-facts.port.js";
import type { CarrierCallStatus } from "../carrier-webhook-adapter.js";
import { decimalMicros } from "../http/money.js";
import { ProviderApiError, type ProviderApiOptions } from "../http/provider-api.js";
import { PlivoApi } from "./plivo-api.js";
import type { PlivoCredentials } from "./plivo-credentials.js";

/**
 * A Plivo call's record (`GET Call/{uuid}/`): how it ended and what it cost. A record here is of
 * an ended call, so its status is always terminal. Plivo bills in USD.
 */
export function plivoCallStatus(record: Record<string, unknown>): CarrierCallStatus {
  const state = typeof record.call_state === "string" ? record.call_state.toUpperCase() : "";
  switch (state) {
    case "ANSWER":
    case "ANSWERED":
      return "completed";
    case "BUSY":
      return "busy";
    case "NO_ANSWER":
    case "NOANSWER":
    case "TIMEOUT":
      return "no-answer";
    case "CANCEL":
    case "CANCELLED":
    case "CANCELED":
      return "canceled";
    case "FAILED":
    case "ERROR":
      return "failed";
    default:
      return typeof record.answer_time === "string" && record.answer_time !== "" ? "completed" : "failed";
  }
}

export class PlivoCallFactsAdapter implements CarrierCallFactsPort {
  private readonly api: PlivoApi;

  constructor(credentials: PlivoCredentials, options: ProviderApiOptions = {}) {
    this.api = new PlivoApi(credentials, options);
  }

  async lookup(providerCallId: string): Promise<CarrierCallLookup> {
    let body: unknown;
    try {
      body = await this.api.request("GET", `/Call/${encodeURIComponent(providerCallId)}/`);
    } catch (error) {
      const status = error instanceof ProviderApiError ? error.status : null;
      // A just-ended call's record can lag: "not there yet" is retried, never taken as final.
      if (status === 404) return { kind: "unavailable", permanent: false };
      return { kind: "unavailable", permanent: status === 401 || status === 403 };
    }
    const record = body !== null && typeof body === "object" ? body as Record<string, unknown> : null;
    if (!record) return { kind: "unavailable", permanent: false };
    const billed = typeof record.bill_duration === "number" && Number.isInteger(record.bill_duration) && record.bill_duration >= 0
      ? record.bill_duration : null;
    const micros = decimalMicros(typeof record.total_amount === "number" ? String(record.total_amount) : record.total_amount);
    return {
      kind: "found",
      record: {
        status: plivoCallStatus(record),
        durationSeconds: billed,
        answeredBy: null,
        price: micros === null ? null : { micros, currency: "USD" },
      },
    };
  }
}
