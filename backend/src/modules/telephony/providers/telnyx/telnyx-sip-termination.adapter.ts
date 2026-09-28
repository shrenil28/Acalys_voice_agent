import {
  classifyProviderFailure,
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
  type TelnyxCredentialObservation,
  type TelnyxProfileObservation,
  type TelnyxTerminationPort,
} from "../../outbound/outbound-trunk.port.js";
import { TelnyxApi, telnyxData, telnyxList, type TelnyxApiOptions } from "./telnyx-api.js";

function id(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : typeof value === "number" ? String(value) : null;
}

function profile(remote: Record<string, unknown>): TelnyxProfileObservation | null {
  const profileId = id(remote.id);
  if (!profileId || typeof remote.name !== "string") return null;
  return {
    id: profileId,
    name: remote.name,
    destinations: Array.isArray(remote.whitelisted_destinations)
      ? remote.whitelisted_destinations.filter((entry): entry is string => typeof entry === "string").sort()
      : [],
    enabled: remote.enabled !== false,
  };
}

function credential(remote: Record<string, unknown>): TelnyxCredentialObservation | null {
  const connectionId = id(remote.id);
  if (!connectionId || typeof remote.connection_name !== "string" || typeof remote.user_name !== "string") return null;
  const outbound = (remote.outbound ?? {}) as Record<string, unknown>;
  return {
    id: connectionId,
    name: remote.connection_name,
    userName: remote.user_name,
    profileId: id(outbound.outbound_voice_profile_id),
    active: remote.active !== false,
    sipUriCalling: typeof remote.sip_uri_calling_preference === "string" ? remote.sip_uri_calling_preference : "",
  };
}

/**
 * Telnyx outbound termination objects in a customer's account, through the bounded Telnyx
 * client. Failures are classified once, like every provider here: unavailability is retryable
 * and ambiguous for writes, refusals need a person, and a missing object is `ObjectGone`.
 */
export class TelnyxSipTerminationAdapter implements TelnyxTerminationPort {
  private readonly api: TelnyxApi;

  constructor(apiKey: string, options: TelnyxApiOptions = {}) {
    this.api = new TelnyxApi(apiKey, options);
  }

  async findProfile(name: string): Promise<TelnyxProfileObservation | null> {
    const body = await this.call(() => this.api.request("GET", "/outbound_voice_profiles", {
      query: { "filter[name][contains]": name, "page[size]": "250" },
    }));
    const owned = telnyxList(body).filter((entry) => entry.name === name);
    if (owned.length > 1) throw new OutboundTrunkAmbiguityError("more than one Telnyx outbound voice profile carries this binding's name");
    return owned[0] ? profile(owned[0]) : null;
  }

  async createProfile(input: { name: string; destinations: readonly string[] }): Promise<{ id: string }> {
    const body = await this.call(() => this.api.request("POST", "/outbound_voice_profiles", {
      body: {
        name: input.name,
        traffic_type: "conversational",
        service_plan: "global",
        usage_payment_method: "rate-deck",
        enabled: true,
        whitelisted_destinations: [...input.destinations],
      },
    }));
    const created = id(telnyxData(body)?.id);
    if (!created) throw new OutboundTrunkObjectGoneError();
    return { id: created };
  }

  async updateProfile(profileId: string, input: { destinations: readonly string[] }): Promise<void> {
    await this.call(() => this.api.request("PATCH", `/outbound_voice_profiles/${encodeURIComponent(profileId)}`, {
      body: { enabled: true, whitelisted_destinations: [...input.destinations] },
    }));
  }

  async deleteProfile(profileId: string): Promise<void> {
    await this.call(() => this.api.request("DELETE", `/outbound_voice_profiles/${encodeURIComponent(profileId)}`));
  }

  async listCredentials(namePrefix: string): Promise<TelnyxCredentialObservation[]> {
    const body = await this.call(() => this.api.request("GET", "/credential_connections", {
      query: { "filter[connection_name][contains]": namePrefix, "page[size]": "250" },
    }));
    // `contains` is case-insensitive and partial; ownership is the exact prefix.
    return telnyxList(body)
      .map(credential)
      .filter((entry): entry is TelnyxCredentialObservation => entry !== null && entry.name.startsWith(namePrefix));
  }

  async createCredential(input: { name: string; userName: string; password: string; profileId: string }): Promise<{ id: string }> {
    const body = await this.call(() => this.api.request("POST", "/credential_connections", {
      body: {
        connection_name: input.name,
        user_name: input.userName,
        password: input.password,
        active: true,
        // Nobody may call INTO this connection's SIP URI: it exists only to authenticate LiveKit.
        sip_uri_calling_preference: "disabled",
        outbound: { outbound_voice_profile_id: input.profileId },
      },
    }));
    const created = id(telnyxData(body)?.id);
    if (!created) throw new OutboundTrunkObjectGoneError();
    return { id: created };
  }

  async repairCredential(connectionId: string, input: { profileId: string; password: string }): Promise<void> {
    await this.call(() => this.api.request("PATCH", `/credential_connections/${encodeURIComponent(connectionId)}`, {
      body: {
        active: true,
        password: input.password,
        sip_uri_calling_preference: "disabled",
        outbound: { outbound_voice_profile_id: input.profileId },
      },
    }));
  }

  async deleteCredential(connectionId: string): Promise<void> {
    await this.call(() => this.api.request("DELETE", `/credential_connections/${encodeURIComponent(connectionId)}`));
  }

  private async call(operation: () => Promise<unknown>): Promise<unknown> {
    try {
      return await operation();
    } catch (error) {
      throw classifyProviderFailure("carrier", error, "carrier_request_refused");
    }
  }
}
