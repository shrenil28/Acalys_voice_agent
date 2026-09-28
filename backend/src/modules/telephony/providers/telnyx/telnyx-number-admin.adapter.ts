import {
  applicationNumberMismatches,
  applicationNumberRevision,
  type ApplicationNumberDesired,
  type ApplicationRoutedNumber,
  type ApplicationRoutedNumberAdmin,
} from "../../carrier-application/application-number.js";
import {
  CarrierNumberGoneError,
  CarrierPermissionError,
  CarrierUnavailableError,
} from "../../carrier-number-admin.port.js";
import { TelnyxApi, TelnyxApiError, telnyxData, telnyxList, type TelnyxApiOptions } from "./telnyx-api.js";

/**
 * A Telnyx number's routing, as far as it decides where the number's calls go.
 *
 * A Telnyx number reaches Acalys when its `connection_id` is the Call Control application Acalys
 * owns -- and only if nothing on the number diverts the call first. Two settings do: call
 * forwarding (`always` sends every call elsewhere; `on-failure` hands a call to whatever number
 * was left there when Acalys cannot answer) and `translated_number` (which rewrites the dialled
 * number, so the call would no longer match its registration). Both must be off for a number to
 * be ready, the same way a Twilio number's fallback URL and application must be empty.
 */
export type TelnyxNumberRecord = ApplicationRoutedNumber & {
  readonly translatedNumber: string;
  readonly forwarding: { readonly enabled: boolean; readonly forwardsTo: string; readonly type: string };
};

export type TelnyxNumberDesired = ApplicationNumberDesired;

export function telnyxNumberRevision(desired: TelnyxNumberDesired): string {
  return applicationNumberRevision("telnyx", desired);
}

/** The settings on a Telnyx number that divert calls before the application sees them. */
export function telnyxDiversions(record: Pick<TelnyxNumberRecord, "forwarding" | "translatedNumber">): string[] {
  const diversions: string[] = [];
  if (record.forwarding.enabled && record.forwarding.forwardsTo !== "") diversions.push("call_forwarding");
  if (record.translatedNumber !== "") diversions.push("translated_number");
  return diversions;
}

export function telnyxNumberMismatches(desired: TelnyxNumberDesired, record: TelnyxNumberRecord): string[] {
  return applicationNumberMismatches(desired, { ...record, diversions: telnyxDiversions(record), active: record.status === "active" });
}

function str(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

export class TelnyxNumberAdminAdapter implements ApplicationRoutedNumberAdmin {
  private readonly api: TelnyxApi;

  constructor(apiKey: string, options: TelnyxApiOptions = {}) {
    this.api = new TelnyxApi(apiKey, options);
  }

  /** The account's record for one E.164 number, or null when it is not on the account. */
  async observe(number: string): Promise<TelnyxNumberRecord | null> {
    // The filter takes digits only and matches partially; only the exact number is ours.
    const listed = telnyxList(await this.call(() => this.api.request("GET", "/phone_numbers", {
      query: { "filter[phone_number]": number.replace(/^\+/, ""), "page[size]": "250" },
    }))).filter((entry) => entry.phone_number === number);
    if (listed.length === 0) return null;
    if (listed.length > 1) throw new CarrierPermissionError("the number is ambiguous on this account");
    const id = str(listed[0]!.id);
    if (id === "") throw new CarrierUnavailableError();
    const voice = telnyxData(await this.call(() => this.api.request("GET", `/phone_numbers/${encodeURIComponent(id)}/voice`)));
    if (!voice) throw new CarrierUnavailableError();
    const forwarding = (voice.call_forwarding ?? {}) as Record<string, unknown>;
    const status = str(listed[0]!.status);
    const partial = {
      translatedNumber: str(voice.translated_number),
      forwarding: {
        // Telnyx documents the flag as defaulting to true, so an absent flag means enabled.
        enabled: forwarding.call_forwarding_enabled !== false,
        forwardsTo: str(forwarding.forwards_to),
        type: str(forwarding.forwarding_type),
      },
    };
    return {
      id,
      phoneNumber: number,
      status,
      active: status === "active",
      connectionId: str(voice.connection_id ?? listed[0]!.connection_id),
      diversions: telnyxDiversions(partial),
      ...partial,
    };
  }

  /** Converge the number onto `desired`. Diversions are cleared only when routing to Acalys. */
  async apply(routed: ApplicationRoutedNumber, desired: TelnyxNumberDesired): Promise<void> {
    // Only ever handed back what `observe` returned, so the Telnyx fields are there.
    const record = routed as TelnyxNumberRecord;
    const id = encodeURIComponent(record.id);
    if (record.connectionId !== desired.connectionId) {
      await this.call(() => this.api.request("PATCH", `/phone_numbers/${id}`, { body: { connection_id: desired.connectionId } }));
    }
    if (desired.connectionId === "") return;
    const diverted = (record.forwarding.enabled && record.forwarding.forwardsTo !== "") || record.translatedNumber !== "";
    if (diverted) {
      await this.call(() => this.api.request("PATCH", `/phone_numbers/${id}/voice`, {
        body: { call_forwarding: { call_forwarding_enabled: false }, translated_number: "" },
      }));
    }
  }

  /** Telnyx errors are never rethrown as they arrived: only their meaning leaves. */
  private async call(operation: () => Promise<unknown>): Promise<unknown> {
    try {
      return await operation();
    } catch (error) {
      const status = error instanceof TelnyxApiError ? error.status : null;
      if (status === 401 || status === 403) throw new CarrierPermissionError("the credential was refused");
      if (status === 404) throw new CarrierNumberGoneError();
      if (status === null || status === 408 || status === 429 || status >= 500) throw new CarrierUnavailableError();
      throw new CarrierPermissionError("the carrier rejected the request");
    }
  }
}
