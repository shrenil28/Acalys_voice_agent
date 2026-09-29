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
import { CloudonixApi } from "./cloudonix-api.js";
import type { CloudonixCredentials } from "./cloudonix-credentials.js";

/**
 * A number's route on Cloudonix: the DNID that sends it to a voice application.
 *
 * Cloudonix does not sell or hold the number -- it arrives on the customer's own inbound trunks --
 * so there is nothing to prove ownership against, and a number with no DNID is simply not routed
 * yet (`connectionId` ""), never absent. Only an exact DNID for this number is Acalys' to
 * change. A prefix DNID the customer wrote that also matches it is reported as a diversion Acalys
 * will not edit (`dnid_pattern`), since it may route other numbers too.
 *
 * `id` carries the exact DNID's id, which is what Cloudonix's update and delete address.
 */
export class CloudonixNumberAdminAdapter implements ApplicationRoutedNumberAdmin {
  private readonly api: CloudonixApi;

  constructor(credentials: CloudonixCredentials, options: ProviderApiOptions = {}) {
    this.api = new CloudonixApi(credentials, options);
  }

  async observe(number: string): Promise<ApplicationRoutedNumber | null> {
    const digits = number.replace(/^\+/, "");
    if (!/^[1-9][0-9]{6,14}$/.test(digits)) throw new CarrierPermissionError("the number is not E.164");
    let body: unknown;
    try {
      body = await this.call(() => this.api.request("GET", this.api.domain("/dnids")));
    } catch (error) {
      if (!(error instanceof CarrierNumberGoneError)) throw error;
      body = [];
    }
    if (!Array.isArray(body)) throw new CarrierUnavailableError();
    const entries = body.filter((entry): entry is Record<string, unknown> =>
      entry !== null && typeof entry === "object" && (entry as Record<string, unknown>).deletedAt == null);
    const exact = entries.filter((entry) => entry.expression !== true && entry.prefix !== true
      && (entry.dnid === digits || entry.dnid === number || entry.source === number || entry.source === digits));
    if (exact.length > 1) throw new CarrierUnavailableError();
    const patterns = entries.some((entry) => patternMatches(entry, digits));
    const found = exact[0];
    const id = found ? idOf(found.id) : null;
    return {
      id: id ?? "",
      phoneNumber: number,
      connectionId: found ? idOf(found.applicationId) ?? "" : "",
      diversions: patterns ? ["dnid_pattern"] : [],
      active: found ? found.active !== false : true,
      status: found ? (found.active === false ? "inactive" : "active") : "unrouted",
    };
  }

  async apply(record: ApplicationRoutedNumber, desired: ApplicationNumberDesired): Promise<void> {
    const digits = record.phoneNumber.replace(/^\+/, "");
    if (desired.connectionId === "") {
      if (record.id === "") return;
      try {
        await this.call(() => this.api.request("DELETE", this.api.domain(`/dnids/${encodeURIComponent(record.id)}`)));
      } catch (error) {
        if (!(error instanceof CarrierNumberGoneError)) throw error;
      }
      return;
    }
    if (record.id !== "" && record.connectionId === desired.connectionId && record.active) return;
    const body = {
      dnid: digits,
      source: record.phoneNumber,
      applicationId: Number(desired.connectionId),
      expression: false,
      prefix: false,
      global: false,
      asteriskCompatible: false,
    };
    if (record.id !== "") {
      await this.call(() => this.api.request("PUT", this.api.domain(`/dnids/${encodeURIComponent(record.id)}`), { body }));
      return;
    }
    await this.call(() => this.api.request("POST", this.api.domain("/dnids"), { body }));
  }

  /** Cloudonix errors are never rethrown as they arrived: only their meaning leaves. */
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

function idOf(value: unknown): string | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value)
    : typeof value === "string" && /^[0-9]{1,18}$/.test(value) ? value : null;
}

/**
 * Whether a customer's prefix DNID would also take this number.
 *
 * Regular-expression DNIDs are deliberately NOT evaluated: they are customer-written patterns, and
 * compiling one on Acalys' servers hands a customer a way to stall a worker (catastrophic
 * backtracking). Whether an exact DNID outranks a pattern is a certification question.
 */
function patternMatches(entry: Record<string, unknown>, digits: string): boolean {
  if (entry.prefix !== true || typeof entry.dnid !== "string") return false;
  const prefix = entry.dnid.replace(/[^0-9]/g, "");
  return prefix !== "" && digits.startsWith(prefix);
}
