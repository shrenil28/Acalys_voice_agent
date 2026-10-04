import { ProviderApiError } from "../../../telephony/providers/http/provider-api.js";
import { TelnyxApi, telnyxData, telnyxList, type TelnyxApiOptions } from "../../../telephony/providers/telnyx/telnyx-api.js";
import {
  MessagingBindingAmbiguousError, MessagingBindingRefusedError, MessagingBindingUnavailableError,
  type MessagingBindingObservation, type MessagingBindingPort, type MessagingBindingSpec, type ProviderSenderRoute,
} from "../../messaging-binding.port.js";

/**
 * The Telnyx messaging profile Acalys owns in a customer's account (SMS phase 3B), and the
 * assignment of the account's numbers to it.
 *
 * A Telnyx number's inbound texts go to the webhook of the messaging profile it is assigned to
 * (developers.telnyx.com, Messaging Profiles Overview: "Every phone number you use for messaging
 * must be assigned to a messaging profile"). So a number reaches Acalys only while it sits on
 * Acalys' profile, and the profile must be shaped as Acalys requires:
 *
 * - `webhook_api_version: "2"` -- the signed (Ed25519) v2 event format Acalys reads;
 * - no failover URL -- a failed delivery must not hand a STOP to a URL a previous vendor left;
 * - enabled;
 * - no number pool -- a pool picks ANOTHER of the profile's numbers to send from, which would send
 *   from a sender the compliance decision was not about;
 * - no URL shortener -- it rewrites message content after Acalys decided on it;
 * - destinations limited to what Acalys allows from it.
 *
 * Block rules (STOP) are per profile, which is narrower than Acalys' per-organization ledger: the
 * ledger stays authoritative and is checked before every send whatever the profile says.
 */
export const TELNYX_PROFILE_SETTINGS = {
  webhook_api_version: "2",
  webhook_failover_url: "",
  enabled: true,
  number_pool_settings: null,
  url_shortener_settings: null,
} as const;

/** Bump when TELNYX_PROFILE_SETTINGS changes, so every profile is re-applied. */
export const TELNYX_PROFILE_SETTINGS_VERSION = "telnyx-msgprofile.v1";

const DRIFT_CHECKS: ReadonlyArray<readonly [string, (remote: Record<string, unknown>, spec: MessagingBindingSpec) => boolean]> = [
  ["name", (remote, spec) => remote.name === spec.name],
  ["webhook_url", (remote, spec) => remote.webhook_url === spec.webhookUrl],
  // Telnyx reports an unset failover URL as null or "".
  ["failover_url", (remote) => (remote.webhook_failover_url ?? "") === ""],
  ["webhook_api_version", (remote) => String(remote.webhook_api_version) === TELNYX_PROFILE_SETTINGS.webhook_api_version],
  ["disabled", (remote) => remote.enabled === true],
  ["number_pool", (remote) => remote.number_pool_settings === null || remote.number_pool_settings === undefined],
  ["url_shortener", (remote) => remote.url_shortener_settings === null || remote.url_shortener_settings === undefined],
  ["destinations", (remote, spec) => Array.isArray(remote.whitelisted_destinations)
    && sameSet(remote.whitelisted_destinations as unknown[], spec.allowedDestinations)],
];

function sameSet(remote: readonly unknown[], wanted: readonly string[]): boolean {
  const have = new Set(remote.filter((value): value is string => typeof value === "string"));
  return have.size === wanted.length && wanted.every((value) => have.has(value));
}

export function telnyxProfileDrift(remote: Record<string, unknown>, spec: MessagingBindingSpec): string[] {
  return DRIFT_CHECKS.filter(([, holds]) => !holds(remote, spec)).map(([code]) => code);
}

function observation(remote: Record<string, unknown>, spec: MessagingBindingSpec): MessagingBindingObservation | null {
  return typeof remote.id === "string" && remote.id !== "" ? { remoteId: remote.id, drift: telnyxProfileDrift(remote, spec) } : null;
}

const NOT_FOUND = Symbol("not_found");

export class TelnyxMessagingProfilePort implements MessagingBindingPort {
  private readonly api: TelnyxApi;

  constructor(apiKey: string, options: TelnyxApiOptions = {}) {
    this.api = new TelnyxApi(apiKey, options);
  }

  async find(spec: MessagingBindingSpec): Promise<MessagingBindingObservation | null> {
    const body = await this.call(() => this.api.request("GET", "/messaging_profiles", {
      query: { "filter[name][eq]": spec.name, "page[size]": "250" },
    }));
    if (body === NOT_FOUND) return null;
    // A filter is a request, not a guarantee: only the exact name is the claim.
    const owned = telnyxList(body).filter((entry) => entry.name === spec.name);
    if (owned.length > 1) throw new MessagingBindingAmbiguousError();
    return owned[0] ? observation(owned[0], spec) : null;
  }

  async get(remoteId: string, spec: MessagingBindingSpec): Promise<MessagingBindingObservation | null> {
    const body = await this.call(() => this.api.request("GET", `/messaging_profiles/${encodeURIComponent(remoteId)}`));
    if (body === NOT_FOUND) return null;
    const remote = telnyxData(body);
    return remote ? observation(remote, spec) : null;
  }

  async create(spec: MessagingBindingSpec): Promise<{ remoteId: string }> {
    const body = await this.call(() => this.api.request("POST", "/messaging_profiles", { body: this.body(spec) }));
    const id = body === NOT_FOUND ? null : telnyxData(body)?.id;
    // Created, with an answer we cannot read: the next pass finds it by name.
    if (typeof id !== "string" || id === "") throw new MessagingBindingUnavailableError();
    return { remoteId: id };
  }

  async update(remoteId: string, spec: MessagingBindingSpec): Promise<void> {
    const body = await this.call(() => this.api.request("PATCH", `/messaging_profiles/${encodeURIComponent(remoteId)}`, { body: this.body(spec) }));
    if (body === NOT_FOUND) throw new MessagingBindingUnavailableError();
  }

  async delete(remoteId: string): Promise<void> {
    await this.call(() => this.api.request("DELETE", `/messaging_profiles/${encodeURIComponent(remoteId)}`));
  }

  async observeSender(address: string): Promise<ProviderSenderRoute | null> {
    // The filter takes digits and matches partially; only the exact number is the account's.
    const listed = await this.call(() => this.api.request("GET", "/phone_numbers", {
      query: { "filter[phone_number]": address.replace(/^\+/, ""), "page[size]": "250" },
    }));
    if (listed === NOT_FOUND) return null;
    const matches = telnyxList(listed).filter((entry) => entry.phone_number === address);
    if (matches.length === 0) return null;
    if (matches.length > 1) throw new MessagingBindingRefusedError("sender_ambiguous");
    const id = typeof matches[0]!.id === "string" || typeof matches[0]!.id === "number" ? String(matches[0]!.id) : "";
    if (id === "") throw new MessagingBindingUnavailableError();
    const settings = await this.call(() => this.api.request("GET", `/phone_numbers/${encodeURIComponent(id)}/messaging`));
    if (settings === NOT_FOUND) return null;
    const data = telnyxData(settings);
    if (!data || data.phone_number !== address) throw new MessagingBindingUnavailableError();
    const profile = typeof data.messaging_profile_id === "string" && data.messaging_profile_id !== "" ? data.messaging_profile_id : null;
    return { resourceId: id, address, bindingRemoteId: profile };
  }

  async assignSender(resourceId: string, bindingRemoteId: string | null): Promise<void> {
    // `""` unassigns; `null` would mean "keep the current value" (Telnyx Number Settings API).
    const body = await this.call(() => this.api.request("PATCH", `/phone_numbers/${encodeURIComponent(resourceId)}/messaging`, {
      body: { messaging_profile_id: bindingRemoteId ?? "" },
    }));
    if (body === NOT_FOUND) throw new MessagingBindingRefusedError("sender_not_in_account");
  }

  private body(spec: MessagingBindingSpec) {
    return { name: spec.name, webhook_url: spec.webhookUrl, whitelisted_destinations: [...spec.allowedDestinations], ...TELNYX_PROFILE_SETTINGS };
  }

  /** Telnyx errors are never rethrown as they arrived: only their meaning leaves. */
  private async call(operation: () => Promise<unknown>): Promise<unknown> {
    try {
      return await operation();
    } catch (error) {
      const status = error instanceof ProviderApiError ? error.status : null;
      if (status === 404) return NOT_FOUND;
      if (status === null || status === 408 || status === 429 || status >= 500) throw new MessagingBindingUnavailableError();
      if (status === 401 || status === 403) throw new MessagingBindingRefusedError("provider_credentials_refused");
      throw new MessagingBindingRefusedError("provider_request_refused");
    }
  }
}
