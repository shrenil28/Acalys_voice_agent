import type {
  ApplicationNumberDesired,
  ApplicationRoutedNumber,
  ApplicationRoutedNumberAdmin,
} from "../../carrier-application/application-number.js";
import {
  CarrierNumberGoneError,
  CarrierPermissionError,
  CarrierUnavailableError,
} from "../../carrier-number-admin.port.js";
import { ProviderApiError, type ProviderApiOptions } from "../http/provider-api.js";
import type { VonageCredentials } from "./vonage-credentials.js";
import { VonageRestApi } from "./vonage-rest-api.js";

/**
 * A Vonage number's routing: the application it is linked to (`app_id`), changed through the
 * Numbers API. A number's voice can instead be forwarded to a SIP URI or a phone number
 * (`voiceCallbackType` `sip`/`tel`); those are the other things a call can be sent to, so a
 * number that does that names no application, and routing it to Acalys replaces the forwarding.
 *
 * The record's `id` is `<country>:<msisdn>`: the Numbers API needs the country to update a number.
 * Vonage writes numbers as digits without `+`.
 */
const NUMBER_PAGE_SIZE = 25;

function digits(number: string): string {
  return number.replace(/^\+/, "");
}

export function vonageNumberRecord(remote: Record<string, unknown>): ApplicationRoutedNumber | null {
  const msisdn = typeof remote.msisdn === "string" ? remote.msisdn : typeof remote.msisdn === "number" ? String(remote.msisdn) : null;
  const country = typeof remote.country === "string" && /^[A-Z]{2}$/.test(remote.country) ? remote.country : null;
  if (!msisdn || !/^[1-9][0-9]{6,14}$/.test(msisdn) || !country) return null;
  const features = Array.isArray(remote.features) ? remote.features.filter((feature): feature is string => typeof feature === "string") : [];
  const callbackType = typeof remote.voiceCallbackType === "string" ? remote.voiceCallbackType : "";
  const linked = typeof remote.app_id === "string" && remote.app_id !== ""
    ? remote.app_id
    : callbackType === "app" && typeof remote.voiceCallbackValue === "string" ? remote.voiceCallbackValue : "";
  const voice = features.some((feature) => feature.toUpperCase() === "VOICE");
  return {
    id: `${country}:${msisdn}`,
    phoneNumber: `+${msisdn}`,
    connectionId: linked.toLowerCase(),
    diversions: [],
    active: voice,
    status: voice ? "voice_enabled" : "voice_disabled",
  };
}

export class VonageNumberAdminAdapter implements ApplicationRoutedNumberAdmin {
  private readonly api: VonageRestApi;

  constructor(credentials: VonageCredentials, options: ProviderApiOptions = {}) {
    this.api = new VonageRestApi(credentials, options);
  }

  async observe(number: string): Promise<ApplicationRoutedNumber | null> {
    const body = await this.call(() => this.api.request("GET", "/account/numbers", {
      // `pattern` matches loosely (contains); only the exact number is the record.
      query: { pattern: digits(number), search_pattern: "1", size: String(NUMBER_PAGE_SIZE), index: "1" },
    }));
    if (body === null || typeof body !== "object") throw new CarrierUnavailableError();
    const envelope = body as { count?: unknown; numbers?: unknown };
    // Vonage omits `numbers` when the account holds none: a proof of none only with a zero count.
    if (envelope.numbers === undefined) {
      if (envelope.count === 0) return null;
      throw new CarrierUnavailableError();
    }
    if (!Array.isArray(envelope.numbers)) throw new CarrierUnavailableError();
    const matches = envelope.numbers
      .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object")
      .map((entry) => vonageNumberRecord(entry))
      .filter((record): record is ApplicationRoutedNumber => record !== null && record.phoneNumber === number);
    if (matches.length === 0) return null;
    // The search is bounded to one page, so a match on a full page might hide a duplicate.
    if (matches.length > 1) throw new CarrierUnavailableError();
    return matches[0]!;
  }

  async apply(record: ApplicationRoutedNumber, desired: ApplicationNumberDesired): Promise<void> {
    if (record.connectionId === desired.connectionId) return;
    const [country, msisdn] = record.id.split(":");
    if (!country || !msisdn) throw new CarrierUnavailableError();
    const form: Record<string, string> = desired.connectionId === ""
      ? { country, msisdn, app_id: "" }
      : { country, msisdn, app_id: desired.connectionId, voiceCallbackType: "app", voiceCallbackValue: desired.connectionId };
    const answer = await this.call(() => this.api.request("POST", "/number/update", { form }));
    // The Numbers API answers 200 to a refused update; success is `error-code` "200".
    const code = (answer as { "error-code"?: unknown } | null)?.["error-code"];
    if (String(code) !== "200") throw code === undefined ? new CarrierUnavailableError() : new CarrierPermissionError("the carrier rejected the request");
  }

  /** Vonage errors are never rethrown as they arrived: only their meaning leaves. */
  private async call(operation: () => Promise<unknown>): Promise<unknown> {
    try {
      return await operation();
    } catch (error) {
      const status = error instanceof ProviderApiError ? error.status : null;
      if (status === 401 || status === 403) throw new CarrierPermissionError("the credential was refused");
      if (status === 404) throw new CarrierNumberGoneError();
      if (status === null || status === 408 || status === 429 || status >= 500) throw new CarrierUnavailableError();
      throw new CarrierPermissionError("the carrier rejected the request");
    }
  }
}
