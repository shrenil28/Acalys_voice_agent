import twilioSdk from "twilio";
import type { CarrierCallFactsPort, CarrierCallLookup } from "../carrier-call-facts.port.js";
import type { CarrierAnsweredBy, CarrierCallStatus } from "../carrier-webhook-adapter.js";
import type { TwilioCredentials } from "./twilio-credentials.js";

const { Twilio } = twilioSdk;

const CALL_STATUSES: ReadonlySet<string> = new Set([
  "queued", "initiated", "ringing", "in-progress", "completed", "busy", "no-answer", "canceled", "failed",
]);
const ANSWERED_BY: ReadonlySet<string> = new Set([
  "human", "machine_start", "machine_end_beep", "machine_end_silence", "machine_end_other", "fax", "unknown",
]);
const CALL_SID = /^CA[0-9a-f]{32}$/;

/** The subset of a Twilio Call resource this reads. */
export type TwilioCallResource = {
  status?: string | null;
  duration?: string | null;
  price?: string | number | null;
  priceUnit?: string | null;
  answeredBy?: string | null;
};

export type TwilioCallFetcher = (callSid: string) => Promise<TwilioCallResource>;

/**
 * A Twilio price in exact millionths.
 *
 * Twilio reports a CHARGE as a negative decimal string ("-0.01300"). Parsed digit by digit, never
 * through floating point, and stored as a positive amount. Anything else -- more than six decimal
 * places, an exponent, a positive "price" -- is not a price this can record faithfully.
 */
export function twilioPriceMicros(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === "number" ? String(value) : value.trim();
  const match = /^-?(\d{1,9})(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) return null;
  if (!text.startsWith("-") && Number(text) !== 0) return null;
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
}

export function normalizeTwilioCall(resource: TwilioCallResource): CarrierCallLookup {
  const status = CALL_STATUSES.has(resource.status ?? "") ? resource.status as CarrierCallStatus : "other";
  const duration = resource.duration && /^\d{1,9}$/.test(resource.duration) ? Number(resource.duration) : null;
  const micros = twilioPriceMicros(resource.price);
  const currency = (resource.priceUnit ?? "").toUpperCase();
  return {
    kind: "found",
    record: {
      status,
      durationSeconds: duration,
      answeredBy: ANSWERED_BY.has(resource.answeredBy ?? "") ? resource.answeredBy as CarrierAnsweredBy : null,
      price: micros !== null && /^[A-Z]{3}$/.test(currency) ? { micros, currency } : null,
    },
  };
}

/** Twilio's Calls API, for one account. The token never leaves the client it built. */
export class TwilioCallFactsAdapter implements CarrierCallFactsPort {
  constructor(private readonly fetchCall: TwilioCallFetcher) {}

  static forCredentials(credentials: TwilioCredentials): TwilioCallFactsAdapter {
    const client = new Twilio(credentials.accountSid, credentials.authToken);
    return new TwilioCallFactsAdapter((sid) => client.calls(sid).fetch() as Promise<TwilioCallResource>);
  }

  async lookup(providerCallId: string): Promise<CarrierCallLookup> {
    // Only ever a well-formed Call SID reaches a URL path.
    if (!CALL_SID.test(providerCallId)) return { kind: "not_found" };
    try {
      return normalizeTwilioCall(await this.fetchCall(providerCallId));
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      if (status === 404) return { kind: "not_found" };
      // A refused credential will not fix itself on the next tick, but the account may be
      // rotated; it is retried on the same schedule and gives up at the same deadline.
      return { kind: "unavailable", permanent: false };
    }
  }
}
