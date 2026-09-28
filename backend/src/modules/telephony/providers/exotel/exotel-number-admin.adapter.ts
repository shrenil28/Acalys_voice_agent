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
import { ExotelApi } from "./exotel-api.js";
import type { ExotelCredentials } from "./exotel-credentials.js";
import { exotelData, exotelId } from "./exotel-envelope.js";

const PAGE = 100;
/** 5,000 ExoPhones. A scan that cannot finish cannot prove a number is not the account's. */
const MAX_PAGES = 50;

/**
 * An ExoPhone's routing: the SIP trunk it is mapped to (`trunk-maps`), in `pstn` mode.
 *
 * - The number must be an ExoPhone of THIS account with voice: that is what makes importing it
 *   more than a claim.
 * - `flow` mode would send the number's calls into Exotel's Voice AI journey instead of the
 *   trunk; it is a diversion, repaired by switching the mapping back to `pstn`.
 * - Mapping to Acalys' trunk first unmaps the number from any other trunk: an ExoPhone maps to
 *   one trunk, and importing a number means Acalys routes it.
 *
 * `id` carries the mapping id, which is what Exotel's update and unmap calls address.
 */
export class ExotelNumberAdminAdapter implements ApplicationRoutedNumberAdmin {
  private readonly api: ExotelApi;

  constructor(credentials: ExotelCredentials, options: ProviderApiOptions = {}) {
    this.api = new ExotelApi(credentials, options);
  }

  async observe(number: string): Promise<ApplicationRoutedNumber | null> {
    const exophone = await this.exophone(number);
    if (!exophone) return null;
    const voice = (exophone.capabilities as { voice?: unknown } | undefined)?.voice !== false;
    const mapping = await this.mapping(number);
    return {
      id: mapping?.id ?? "",
      phoneNumber: number,
      connectionId: mapping?.trunkSid ?? "",
      diversions: mapping && mapping.mode !== "pstn" ? ["trunk_mode"] : [],
      active: voice,
      status: voice ? "active" : "voice_disabled",
    };
  }

  async apply(record: ApplicationRoutedNumber, desired: ApplicationNumberDesired): Promise<void> {
    const mapped = record.connectionId !== "" && record.id !== "";
    if (mapped && record.connectionId !== desired.connectionId) {
      try {
        await this.call(() => this.api.request("DELETE", this.api.v2(`/trunks/${encodeURIComponent(record.connectionId)}/phone-numbers`), {
          query: { id: record.id },
        }));
      } catch (error) {
        // Unmapped already is unmapped.
        if (!(error instanceof CarrierNumberGoneError)) throw error;
      }
    }
    if (desired.connectionId === "") return;
    if (mapped && record.connectionId === desired.connectionId) {
      if (record.diversions.length === 0) return;
      await this.call(() => this.api.request("PUT", this.api.v2(
        `/trunks/${encodeURIComponent(desired.connectionId)}/phone-numbers/${encodeURIComponent(record.id)}`,
      ), { body: { phone_number: record.phoneNumber, mode: "pstn" } }));
      return;
    }
    await this.call(() => this.api.request("POST", this.api.v2(`/trunks/${encodeURIComponent(desired.connectionId)}/phone-numbers`), {
      body: { phone_number: record.phoneNumber, mode: "pstn" },
    }));
  }

  /** The ExoPhone record for exactly this number on this account, or null. */
  private async exophone(number: string): Promise<Record<string, unknown> | null> {
    const matches: Record<string, unknown>[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const body = await this.call(() => this.api.request("GET", this.api.v2beta("/IncomingPhoneNumbers"), {
        query: { page: String(page), page_size: String(PAGE) },
      }));
      const list = (body as { incoming_phone_numbers?: unknown } | null)?.incoming_phone_numbers;
      if (!Array.isArray(list)) throw new CarrierUnavailableError();
      matches.push(...list.filter((entry): entry is Record<string, unknown> =>
        entry !== null && typeof entry === "object" && (entry as Record<string, unknown>).phone_number === number));
      if (list.length < PAGE) {
        if (matches.length > 1) throw new CarrierUnavailableError();
        return matches[0] ?? null;
      }
    }
    throw new CarrierUnavailableError();
  }

  /** The trunk this number is mapped to, or null when it is mapped to none. */
  private async mapping(number: string): Promise<{ id: string; trunkSid: string; mode: string } | null> {
    let body: unknown;
    try {
      body = await this.call(() => this.api.request("GET", this.api.v2("/trunk-maps"), { query: { exophone: number } }));
    } catch (error) {
      if (error instanceof CarrierNumberGoneError) return null;
      throw error;
    }
    const data = exotelData(body);
    if (!data) throw new CarrierUnavailableError();
    // The lookup is by number; an answer about another number is not an answer.
    if (data.exophone !== undefined && data.exophone !== number) throw new CarrierUnavailableError();
    const id = exotelId(data.phone_number_id);
    const trunkSid = exotelId(data.trunk_sid);
    if (!id || !trunkSid) return null;
    return { id, trunkSid, mode: typeof data.mode === "string" ? data.mode.toLowerCase() : "" };
  }

  /** Exotel errors are never rethrown as they arrived: only their meaning leaves. */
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
