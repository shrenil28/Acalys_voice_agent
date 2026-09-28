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
import { VobizApi } from "./vobiz-api.js";
import type { VobizCredentials } from "./vobiz-credentials.js";

/**
 * A Vobiz number's routing: the application it is attached to (`application_id`), changed through
 * the number's own `application` sub-resource. Vobiz numbers carry no forwarding of their own, so
 * nothing else diverts a call before the application sees it.
 *
 * A main account's number list also returns its subaccounts' numbers. Only a number this very
 * account owns is observed; a subaccount's number is not this account's to route.
 */
export class VobizNumberAdminAdapter implements ApplicationRoutedNumberAdmin {
  private readonly api: VobizApi;

  constructor(private readonly credentials: VobizCredentials, options: ProviderApiOptions = {}) {
    this.api = new VobizApi(credentials, options);
  }

  async observe(number: string): Promise<ApplicationRoutedNumber | null> {
    const body = await this.call(() => this.api.request("GET", this.api.account("/numbers"), {
      query: { search: number, page: "1", per_page: "25" },
    }));
    const items = (body as { items?: unknown } | null)?.items;
    if (!Array.isArray(items)) throw new CarrierUnavailableError();
    // `search` matches loosely; only the exact number, owned by this account, is the record.
    const matches = items.filter((entry): entry is Record<string, unknown> =>
      entry !== null && typeof entry === "object" && (entry as Record<string, unknown>).e164 === number);
    const owned = matches.filter((entry) => entry.account_id === this.credentials.authId);
    if (owned.length === 0) return null;
    if (owned.length > 1) throw new CarrierUnavailableError();
    const remote = owned[0]!;
    const status = typeof remote.status === "string" ? remote.status : "";
    const voice = remote.voice_enabled !== false
      && (remote.capabilities as { voice?: unknown } | undefined)?.voice !== false;
    const applicationId = remote.application_id;
    return {
      id: number,
      phoneNumber: number,
      connectionId: typeof applicationId === "string" ? applicationId
        : typeof applicationId === "number" && Number.isSafeInteger(applicationId) ? String(applicationId) : "",
      diversions: [],
      // A number pending release, blocked, or without voice rings nowhere Acalys can answer.
      active: voice && status === "active" && remote.is_blocked !== true,
      status: status || "unknown",
    };
  }

  async apply(record: ApplicationRoutedNumber, desired: ApplicationNumberDesired): Promise<void> {
    if (record.connectionId === desired.connectionId) return;
    const path = this.api.account(`/numbers/${encodeURIComponent(record.phoneNumber)}/application`);
    if (desired.connectionId === "") {
      try {
        await this.call(() => this.api.request("DELETE", path));
      } catch (error) {
        // Detached already is detached.
        if (!(error instanceof CarrierNumberGoneError)) throw error;
      }
      return;
    }
    await this.call(() => this.api.request("POST", path, { body: { application_id: desired.connectionId } }));
  }

  /** Vobiz errors are never rethrown as they arrived: only their meaning leaves. */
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
