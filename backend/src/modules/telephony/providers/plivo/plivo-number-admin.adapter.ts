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
import { PlivoApi } from "./plivo-api.js";
import type { PlivoCredentials } from "./plivo-credentials.js";

/**
 * A Plivo number's routing: the application it is linked to (`app_id`, reported as the
 * application's resource URI). Plivo numbers carry no forwarding of their own, so nothing else
 * diverts a call before the application sees it.
 */
export function plivoApplicationIdFromUri(uri: unknown): string {
  if (typeof uri !== "string") return "";
  return /\/Application\/([A-Za-z0-9_-]{1,128})\/?$/.exec(uri)?.[1] ?? "";
}

export class PlivoNumberAdminAdapter implements ApplicationRoutedNumberAdmin {
  private readonly api: PlivoApi;

  constructor(credentials: PlivoCredentials, options: ProviderApiOptions = {}) {
    this.api = new PlivoApi(credentials, options);
  }

  async observe(number: string): Promise<ApplicationRoutedNumber | null> {
    let body: unknown;
    try {
      body = await this.call(() => this.api.request("GET", `/Number/${encodeURIComponent(number.replace(/^\+/, ""))}/`));
    } catch (error) {
      if (error instanceof CarrierNumberGoneError) return null;
      throw error;
    }
    const remote = body !== null && typeof body === "object" ? body as Record<string, unknown> : null;
    if (!remote || typeof remote.number !== "string" || `+${remote.number.replace(/^\+/, "")}` !== number) {
      throw new CarrierUnavailableError();
    }
    const voiceEnabled = remote.voice_enabled !== false;
    return {
      id: remote.number,
      phoneNumber: number,
      connectionId: plivoApplicationIdFromUri(remote.application),
      diversions: [],
      active: voiceEnabled,
      status: voiceEnabled ? "voice_enabled" : "voice_disabled",
    };
  }

  async apply(record: ApplicationRoutedNumber, desired: ApplicationNumberDesired): Promise<void> {
    if (record.connectionId === desired.connectionId) return;
    await this.call(() => this.api.request("POST", `/Number/${encodeURIComponent(record.id)}/`, { body: { app_id: desired.connectionId } }));
  }

  /** Plivo errors are never rethrown as they arrived: only their meaning leaves. */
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
