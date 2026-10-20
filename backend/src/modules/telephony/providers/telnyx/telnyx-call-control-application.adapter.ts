import type {
  CarrierApplicationDesiredSpec,
  CarrierApplicationObservation,
  CarrierApplicationPort,
} from "../../carrier-application/carrier-application.port.js";
import {
  classifyProviderFailure,
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
} from "../../outbound/outbound-trunk.port.js";
import { TelnyxApi, telnyxData, telnyxList, type TelnyxApiOptions } from "./telnyx-api.js";

/**
 * The Telnyx Call Control application Acalys owns in a customer's account.
 *
 * Every setting below is part of how the Telnyx integration works, not a preference:
 *
 * - `webhook_api_version: "2"` -- Telnyx defaults to the v1 format, which is neither signed
 *   with Ed25519 nor shaped as the events Acalys reads.
 * - no failover URL -- a failed delivery must not hand the call's events to whatever URL a
 *   previous vendor left there.
 * - `first_command_timeout` -- Acalys commands each call from a durable job after storing its
 *   event. If Acalys never commands it (an outage), Telnyx ends the call after this many seconds
 *   rather than leaving the caller ringing.
 * - `redact_dtmf_debug_logging` -- keypad digits (card numbers, PINs) stay out of Telnyx's logs.
 * - `call_cost_in_webhooks: true` -- each leg's `call.cost` event is how Acalys learns what a
 *   call cost; Telnyx publishes no price on a call record to fetch.
 */
export const TELNYX_APPLICATION_SETTINGS = {
  webhook_api_version: "2",
  webhook_event_failover_url: "",
  first_command_timeout: true,
  first_command_timeout_secs: 30,
  active: true,
  anchorsite_override: "Latency",
  dtmf_type: "RFC 2833",
  redact_dtmf_debug_logging: true,
  call_cost_in_webhooks: true,
} as const;

/** Bump when TELNYX_APPLICATION_SETTINGS changes, so every application is re-applied. */
export const TELNYX_APPLICATION_SETTINGS_VERSION = "telnyx-ccapp.v2";

const DRIFT_CHECKS: ReadonlyArray<readonly [string, (remote: Record<string, unknown>, spec: CarrierApplicationDesiredSpec) => boolean]> = [
  ["name", (remote, spec) => remote.application_name === spec.name],
  ["events_url", (remote, spec) => remote.webhook_event_url === spec.eventsUrl],
  ["webhook_api_version", (remote) => String(remote.webhook_api_version) === TELNYX_APPLICATION_SETTINGS.webhook_api_version],
  // Telnyx reports an unset failover URL as null or "".
  ["failover_url", (remote) => (remote.webhook_event_failover_url ?? "") === ""],
  ["first_command_timeout", (remote) => remote.first_command_timeout === true
    && remote.first_command_timeout_secs === TELNYX_APPLICATION_SETTINGS.first_command_timeout_secs],
  ["inactive", (remote) => remote.active !== false],
  ["anchorsite", (remote) => remote.anchorsite_override === TELNYX_APPLICATION_SETTINGS.anchorsite_override],
  ["dtmf_type", (remote) => remote.dtmf_type === TELNYX_APPLICATION_SETTINGS.dtmf_type],
  ["dtmf_logging", (remote) => remote.redact_dtmf_debug_logging === true],
  ["call_cost", (remote) => remote.call_cost_in_webhooks === true],
];

export function telnyxApplicationDrift(remote: Record<string, unknown>, spec: CarrierApplicationDesiredSpec): string[] {
  return DRIFT_CHECKS.filter(([, holds]) => !holds(remote, spec)).map(([code]) => code);
}

function observation(remote: Record<string, unknown>, spec: CarrierApplicationDesiredSpec): CarrierApplicationObservation | null {
  const id = remote.id;
  if (typeof id !== "string" && typeof id !== "number") return null;
  return { id: String(id), drift: telnyxApplicationDrift(remote, spec) };
}

export class TelnyxCallControlApplicationAdapter implements CarrierApplicationPort {
  private readonly api: TelnyxApi;

  constructor(apiKey: string, options: TelnyxApiOptions = {}) {
    this.api = new TelnyxApi(apiKey, options);
  }

  async find(spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null> {
    const body = await this.call(() => this.api.request("GET", "/call_control_applications", {
      query: { "filter[application_name][contains]": spec.name, "page[size]": "250" },
    }));
    // `contains` is a filter, not a match: only the exact name is the claim.
    const owned = telnyxList(body).filter((entry) => entry.application_name === spec.name);
    if (owned.length > 1) throw new OutboundTrunkAmbiguityError("carrier_application_duplicated");
    return owned[0] ? observation(owned[0], spec) : null;
  }

  async get(id: string, spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null> {
    try {
      const body = await this.call(() => this.api.request("GET", `/call_control_applications/${encodeURIComponent(id)}`));
      const remote = telnyxData(body);
      return remote ? observation(remote, spec) : null;
    } catch (error) {
      if (error instanceof OutboundTrunkObjectGoneError) return null;
      throw error;
    }
  }

  async create(spec: CarrierApplicationDesiredSpec): Promise<{ id: string }> {
    const body = await this.call(() => this.api.request("POST", "/call_control_applications", { body: this.body(spec) }));
    const id = telnyxData(body)?.id;
    if (typeof id !== "string" && typeof id !== "number") throw new OutboundTrunkObjectGoneError();
    return { id: String(id) };
  }

  async update(id: string, spec: CarrierApplicationDesiredSpec): Promise<void> {
    await this.call(() => this.api.request("PATCH", `/call_control_applications/${encodeURIComponent(id)}`, { body: this.body(spec) }));
  }

  async delete(id: string): Promise<void> {
    try {
      await this.call(() => this.api.request("DELETE", `/call_control_applications/${encodeURIComponent(id)}`));
    } catch (error) {
      if (!(error instanceof OutboundTrunkObjectGoneError)) throw error;
    }
  }

  private body(spec: CarrierApplicationDesiredSpec) {
    return { application_name: spec.name, webhook_event_url: spec.eventsUrl, ...TELNYX_APPLICATION_SETTINGS };
  }

  private async call(operation: () => Promise<unknown>): Promise<unknown> {
    try {
      return await operation();
    } catch (error) {
      throw classifyProviderFailure("carrier", error, "carrier_request_refused");
    }
  }
}
