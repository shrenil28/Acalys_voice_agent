import type {
  CarrierApplicationDesiredSpec,
  CarrierApplicationObservation,
  CarrierApplicationPort,
} from "../../carrier-application/carrier-application.port.js";
import {
  classifyProviderFailure,
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
  OutboundTrunkUnavailableError,
} from "../../outbound/outbound-trunk.port.js";
import type { ProviderApiOptions } from "../http/provider-api.js";
import { CloudonixApi } from "./cloudonix-api.js";
import type { CloudonixCredentials } from "./cloudonix-credentials.js";

/**
 * The Cloudonix voice application Acalys owns on a customer's domain: every DNID bound to it runs
 * Acalys' CXML. Settings Acalys requires, reported as drift when changed:
 *
 * - type `cxml`, fetched by POST from Acalys' answer route (the `<Dial action>` goes to its dial
 *   route, named in each answer);
 * - active.
 */
export const CLOUDONIX_APPLICATION_SETTINGS_VERSION = "cloudonix-app.v1";

export function cloudonixApplicationUrls(spec: CarrierApplicationDesiredSpec) {
  return { answer: `${spec.eventsUrl}/answer`, dial: `${spec.eventsUrl}/dial` };
}

export function cloudonixApplicationDrift(remote: Record<string, unknown>, spec: CarrierApplicationDesiredSpec): string[] {
  const drift: string[] = [];
  if (remote.name !== spec.name) drift.push("name");
  if (remote.url !== cloudonixApplicationUrls(spec).answer) drift.push("url");
  if (String(remote.method ?? "").toUpperCase() !== "POST") drift.push("method");
  if (remote.type !== "cxml") drift.push("type");
  if (remote.active === false) drift.push("active");
  return drift;
}

function applicationId(remote: Record<string, unknown>): string | null {
  const id = remote.id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? String(id)
    : typeof id === "string" && /^[0-9]{1,18}$/.test(id) ? id : null;
}

function objects(body: unknown): Record<string, unknown>[] {
  if (!Array.isArray(body)) throw new OutboundTrunkUnavailableError("carrier");
  return body.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object");
}

export class CloudonixApplicationAdapter implements CarrierApplicationPort {
  private readonly api: CloudonixApi;

  constructor(credentials: CloudonixCredentials, options: ProviderApiOptions = {}) {
    this.api = new CloudonixApi(credentials, options);
  }

  async find(spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null> {
    let body: unknown;
    try {
      body = await this.call(() => this.api.request("GET", this.api.domain("/applications")));
    } catch (error) {
      // Cloudonix answers 404 for a domain with no applications at all.
      if (error instanceof OutboundTrunkObjectGoneError) return null;
      throw error;
    }
    const owned = objects(body).filter((entry) => entry.name === spec.name && entry.deletedAt == null);
    if (owned.length > 1) throw new OutboundTrunkAmbiguityError("carrier_application_duplicated");
    const found = owned[0];
    const id = found ? applicationId(found) : null;
    return found && id ? { id, drift: cloudonixApplicationDrift(found, spec) } : null;
  }

  async get(id: string, spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null> {
    try {
      const body = await this.call(() => this.api.request("GET", this.api.domain(`/applications/${encodeURIComponent(id)}`)));
      const remote = body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
      if (!remote || applicationId(remote) !== id || remote.deletedAt != null) return null;
      return { id, drift: cloudonixApplicationDrift(remote, spec) };
    } catch (error) {
      if (error instanceof OutboundTrunkObjectGoneError) return null;
      throw error;
    }
  }

  async create(spec: CarrierApplicationDesiredSpec): Promise<{ id: string }> {
    const body = await this.call(() => this.api.request("POST", this.api.domain("/applications"), {
      body: { name: spec.name, ...this.settings(spec) },
    }));
    const id = body !== null && typeof body === "object" ? applicationId(body as Record<string, unknown>) : null;
    if (!id) throw new OutboundTrunkObjectGoneError();
    return { id };
  }

  async update(id: string, spec: CarrierApplicationDesiredSpec): Promise<void> {
    // The name is immutable at Cloudonix (read-only on the object): a renamed application is not
    // one this update can repair, and stays drift.
    await this.call(() => this.api.request("PUT", this.api.domain(`/applications/${encodeURIComponent(id)}`), {
      body: this.settings(spec),
    }));
  }

  async delete(id: string): Promise<void> {
    try {
      await this.call(() => this.api.request("DELETE", this.api.domain(`/applications/${encodeURIComponent(id)}`)));
    } catch (error) {
      if (!(error instanceof OutboundTrunkObjectGoneError)) throw error;
    }
  }

  private settings(spec: CarrierApplicationDesiredSpec) {
    return { type: "cxml", url: cloudonixApplicationUrls(spec).answer, method: "POST" };
  }

  private async call(operation: () => Promise<unknown>): Promise<unknown> {
    try {
      return await operation();
    } catch (error) {
      throw classifyProviderFailure("carrier", error, "carrier_request_refused");
    }
  }
}
