import { createHash } from "node:crypto";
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
export type TelnyxNumberRecord = {
  readonly id: string;
  readonly phoneNumber: string;
  readonly status: string;
  readonly connectionId: string;
  readonly translatedNumber: string;
  readonly forwarding: { readonly enabled: boolean; readonly forwardsTo: string; readonly type: string };
};

/** `connectionId` is the owned application's carrier id, or "" to detach the number. */
export type TelnyxNumberDesired = { readonly connectionId: string };

export function telnyxNumberRevision(desired: TelnyxNumberDesired): string {
  return createHash("sha256").update(JSON.stringify(["telnyx-number.v1", desired.connectionId]), "utf8").digest("hex");
}

/** Codes for each way the number differs from `desired`, most decisive first. */
export function telnyxNumberMismatches(desired: TelnyxNumberDesired, record: TelnyxNumberRecord): string[] {
  const mismatches: string[] = [];
  if (record.connectionId !== desired.connectionId) mismatches.push("connection_id");
  if (desired.connectionId !== "") {
    if (record.forwarding.enabled && record.forwarding.forwardsTo !== "") mismatches.push("call_forwarding");
    if (record.translatedNumber !== "") mismatches.push("translated_number");
    // Not something Acalys can change: a number mid-port or awaiting documents rings nowhere yet.
    if (record.status !== "active") mismatches.push("number_status");
  }
  return mismatches;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

export class TelnyxNumberAdminAdapter {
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
    return {
      id,
      phoneNumber: number,
      status: str(listed[0]!.status),
      connectionId: str(voice.connection_id ?? listed[0]!.connection_id),
      translatedNumber: str(voice.translated_number),
      forwarding: {
        // Telnyx documents the flag as defaulting to true, so an absent flag means enabled.
        enabled: forwarding.call_forwarding_enabled !== false,
        forwardsTo: str(forwarding.forwards_to),
        type: str(forwarding.forwarding_type),
      },
    };
  }

  /** Converge the number onto `desired`. Diversions are cleared only when routing to Acalys. */
  async apply(record: TelnyxNumberRecord, desired: TelnyxNumberDesired): Promise<void> {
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
