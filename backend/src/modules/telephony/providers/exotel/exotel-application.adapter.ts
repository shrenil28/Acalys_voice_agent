import { createHash } from "node:crypto";
import type {
  CarrierApplicationDesiredSpec,
  CarrierApplicationObservation,
  CarrierApplicationPort,
} from "../../carrier-application/carrier-application.port.js";
import {
  classifyProviderFailure,
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
  OutboundTrunkRefusedError,
  OutboundTrunkUnavailableError,
} from "../../outbound/outbound-trunk.port.js";
import type { ProviderApiOptions } from "../http/provider-api.js";
import { ExotelApi } from "./exotel-api.js";
import type { ExotelCredentials } from "./exotel-credentials.js";
import { exotelData, exotelId, exotelList, type ExotelItem } from "./exotel-envelope.js";

/**
 * The Exotel SIP trunk Acalys owns in a customer's account: its "application".
 *
 * Every imported ExoPhone is mapped to it, and its one destination URI is the organization's
 * LiveKit SIP host, where the trunk-first rule admits the call. The customer's flow sends a call
 * here with a Connect applet dialling `sip:<trunk_sid>`, the one step Exotel's API cannot take.
 *
 * Settings Acalys requires, reported as drift when changed:
 * - the owned name (Exotel allows 16 letters, digits and underscores, so it is derived);
 * - exactly one destination URI, the one the spec names (a second would share this account's
 *   calls with somewhere else);
 * - the trunk `active` -- not something the API can change, so a suspended trunk stays drift.
 */
export const EXOTEL_TRUNK_SETTINGS_VERSION = "exotel-trunk.v1";

const PAGE = 50;
/** 2,000 trunks. A scan that cannot finish cannot prove there is no owned trunk. */
const MAX_PAGES = 40;

/** The owned trunk name for an application: `acalys_` and nine hex digits of its name's hash. */
export function exotelTrunkName(spec: CarrierApplicationDesiredSpec): string {
  return `acalys_${createHash("sha256").update(spec.name, "utf8").digest("hex").slice(0, 9)}`;
}

/**
 * A destination as Exotel may echo it: an optional `sip:` scheme and host case are not meaning,
 * the port and transport are.
 */
export function normalizeExotelDestination(value: string): string {
  const bare = value.trim().replace(/^sip:/i, "");
  const [hostPort = "", ...params] = bare.split(";");
  return [hostPort.toLowerCase(), ...params.map((param) => param.toLowerCase())].join(";");
}

export function exotelTrunkDrift(
  trunk: ExotelItem,
  destinations: readonly string[],
  spec: CarrierApplicationDesiredSpec,
): string[] {
  const drift: string[] = [];
  if (trunk.trunk_name !== exotelTrunkName(spec)) drift.push("name");
  if (String(trunk.status ?? "").toLowerCase() !== "active") drift.push("status");
  const wanted = spec.sipDestination ? normalizeExotelDestination(spec.sipDestination) : null;
  if (!wanted || destinations.length !== 1 || normalizeExotelDestination(destinations[0]!) !== wanted) {
    drift.push("destination_uri");
  }
  return drift;
}

export class ExotelApplicationAdapter implements CarrierApplicationPort {
  private readonly api: ExotelApi;

  constructor(private readonly credentials: ExotelCredentials, options: ProviderApiOptions = {}) {
    this.api = new ExotelApi(credentials, options);
  }

  async find(spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null> {
    const name = exotelTrunkName(spec);
    const owned: ExotelItem[] = [];
    let complete = false;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const list = exotelList(await this.call(() => this.api.request("GET", this.api.v2("/trunks"), {
        query: { page_size: String(PAGE), offset: String(page * PAGE) },
      })));
      if (!list) throw new OutboundTrunkUnavailableError("carrier");
      owned.push(...list.items.filter((trunk) => trunk.trunk_name === name));
      if (!list.more || list.items.length < PAGE) {
        complete = true;
        break;
      }
    }
    if (!complete) throw new OutboundTrunkUnavailableError("carrier");
    if (owned.length > 1) throw new OutboundTrunkAmbiguityError("carrier_application_duplicated");
    const id = owned[0] ? exotelId(owned[0].trunk_sid) : null;
    return id ? this.observe(id, owned[0]!, spec) : null;
  }

  async get(id: string, spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null> {
    const trunk = await this.trunk(id);
    return trunk ? this.observe(id, trunk, spec) : null;
  }

  async create(spec: CarrierApplicationDesiredSpec): Promise<{ id: string }> {
    const created = exotelData(await this.call(() => this.api.request("POST", this.api.v2("/trunks"), {
      body: {
        trunk_name: exotelTrunkName(spec),
        nso_code: "ANY-ANY",
        domain_name: `${this.credentials.accountSid}.pstn.exotel.com`,
      },
    })));
    const id = created ? exotelId(created.trunk_sid) : null;
    if (!id) throw new OutboundTrunkObjectGoneError();
    // The destination is part of what the application IS; a failure here leaves drift the next
    // pass repairs on the trunk it then finds by name.
    await this.convergeDestinations(id, [], spec);
    return { id };
  }

  async update(id: string, spec: CarrierApplicationDesiredSpec): Promise<void> {
    const trunk = await this.trunk(id);
    if (!trunk) throw new OutboundTrunkObjectGoneError();
    if (trunk.trunk_name !== exotelTrunkName(spec)) {
      await this.call(() => this.api.request("PUT", this.api.v2(`/trunks/${encodeURIComponent(id)}`), {
        body: { trunk_name: exotelTrunkName(spec) },
      }));
    }
    await this.convergeDestinations(id, await this.destinations(id), spec);
  }

  async delete(id: string): Promise<void> {
    try {
      // Irreversible at Exotel: also removes the trunk's number mappings, credentials and URIs.
      await this.call(() => this.api.request("DELETE", this.api.v2("/trunks"), { query: { trunk_sid: id } }));
    } catch (error) {
      if (!(error instanceof OutboundTrunkObjectGoneError)) throw error;
    }
  }

  private async observe(id: string, trunk: ExotelItem, spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation> {
    const destinations = (await this.destinations(id)).map((entry) => entry.destination);
    return { id, drift: exotelTrunkDrift(trunk, destinations, spec) };
  }

  private async trunk(id: string): Promise<ExotelItem | null> {
    let body: unknown;
    try {
      body = await this.call(() => this.api.request("GET", this.api.v2("/trunks"), { query: { trunk_sid: id } }));
    } catch (error) {
      if (error instanceof OutboundTrunkObjectGoneError) return null;
      throw error;
    }
    const list = exotelList(body);
    if (!list) throw new OutboundTrunkUnavailableError("carrier");
    // The filter is Exotel's; only the exact trunk is accepted from what it returns.
    const matches = list.items.filter((trunk) => exotelId(trunk.trunk_sid) === id);
    if (matches.length > 1) throw new OutboundTrunkAmbiguityError("carrier_application_duplicated");
    return matches[0] ?? null;
  }

  private async destinations(id: string): Promise<Array<{ id: string; destination: string }>> {
    const list = exotelList(await this.call(() =>
      this.api.request("GET", this.api.v2(`/trunks/${encodeURIComponent(id)}/destination-uris`))));
    if (!list) throw new OutboundTrunkUnavailableError("carrier");
    return list.items.map((entry) => {
      const entryId = exotelId(entry.id);
      if (!entryId || typeof entry.destination !== "string") throw new OutboundTrunkUnavailableError("carrier");
      return { id: entryId, destination: entry.destination };
    });
  }

  /** Remove every destination that is not the wanted one, then add it if missing. Read back by the caller. */
  private async convergeDestinations(
    id: string,
    current: ReadonlyArray<{ id: string; destination: string }>,
    spec: CarrierApplicationDesiredSpec,
  ): Promise<void> {
    if (!spec.sipDestination) throw new OutboundTrunkUnavailableError("carrier");
    const wanted = normalizeExotelDestination(spec.sipDestination);
    let present = false;
    for (const entry of current) {
      if (!present && normalizeExotelDestination(entry.destination) === wanted) {
        present = true;
        continue;
      }
      await this.call(() => this.api.request("DELETE", this.api.v2(`/trunks/${encodeURIComponent(id)}/destination-uris`), {
        query: { id: entry.id },
      })).catch((error: unknown) => {
        if (!(error instanceof OutboundTrunkObjectGoneError)) throw error;
      });
    }
    if (!present) {
      await this.call(() => this.api.request("POST", this.api.v2(`/trunks/${encodeURIComponent(id)}/destination-uris`), {
        body: { destinations: [{ destination: spec.sipDestination }] },
      })).catch((error: unknown) => {
        // Exotel answers a duplicate with 409 (its code 1008, "already configured"). The caller
        // reads the trunk back, so a destination that is not in fact there is still drift.
        if (!(error instanceof OutboundTrunkRefusedError && error.code === "carrier_conflict")) throw error;
      });
    }
  }

  private async call(operation: () => Promise<unknown>): Promise<unknown> {
    try {
      return await operation();
    } catch (error) {
      throw classifyProviderFailure("carrier", error, "carrier_request_refused");
    }
  }
}
