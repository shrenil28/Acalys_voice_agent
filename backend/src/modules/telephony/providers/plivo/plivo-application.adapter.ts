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
import type { ProviderApiOptions } from "../http/provider-api.js";
import { PlivoApi } from "./plivo-api.js";
import type { PlivoCredentials } from "./plivo-credentials.js";

/**
 * The Plivo application Acalys owns in a customer's account: the answer and hangup URLs every
 * number routed to it calls. Settings Acalys requires, reported as drift when changed:
 *
 * - answer and hangup at Acalys' routes, both POST (the signature covers the POST body);
 * - no fallback answer URL: a failed answer must not hand the call to whatever a previous
 *   vendor left there.
 */
export const PLIVO_APPLICATION_SETTINGS_VERSION = "plivo-app.v1";

export function plivoApplicationUrls(spec: CarrierApplicationDesiredSpec) {
  return { answer: `${spec.eventsUrl}/answer`, hangup: `${spec.eventsUrl}/hangup`, dial: `${spec.eventsUrl}/dial` };
}

export function plivoApplicationDrift(remote: Record<string, unknown>, spec: CarrierApplicationDesiredSpec): string[] {
  const urls = plivoApplicationUrls(spec);
  const drift: string[] = [];
  if (remote.app_name !== spec.name) drift.push("name");
  if (remote.answer_url !== urls.answer) drift.push("answer_url");
  if (String(remote.answer_method ?? "").toUpperCase() !== "POST") drift.push("answer_method");
  if (remote.hangup_url !== urls.hangup) drift.push("hangup_url");
  if (String(remote.hangup_method ?? "").toUpperCase() !== "POST") drift.push("hangup_method");
  if ((remote.fallback_answer_url ?? "") !== "") drift.push("fallback_url");
  return drift;
}

function appId(remote: Record<string, unknown>): string | null {
  const id = remote.app_id;
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : typeof id === "number" ? String(id) : null;
}

export class PlivoApplicationAdapter implements CarrierApplicationPort {
  private readonly api: PlivoApi;

  constructor(credentials: PlivoCredentials, options: ProviderApiOptions = {}) {
    this.api = new PlivoApi(credentials, options);
  }

  async find(spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null> {
    const body = await this.call(() => this.api.request("GET", "/Application/", { query: { app_name: spec.name, limit: "20" } }));
    const objects = (body as { objects?: unknown } | null)?.objects;
    const owned = (Array.isArray(objects) ? objects : [])
      .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object")
      // `app_name` filters by prefix; only the exact name is the claim.
      .filter((entry) => entry.app_name === spec.name);
    if (owned.length > 1) throw new OutboundTrunkAmbiguityError("carrier_application_duplicated");
    const found = owned[0];
    const id = found ? appId(found) : null;
    return found && id ? { id, drift: plivoApplicationDrift(found, spec) } : null;
  }

  async get(id: string, spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null> {
    try {
      const body = await this.call(() => this.api.request("GET", `/Application/${encodeURIComponent(id)}/`));
      const remote = body !== null && typeof body === "object" ? body as Record<string, unknown> : null;
      return remote ? { id, drift: plivoApplicationDrift(remote, spec) } : null;
    } catch (error) {
      if (error instanceof OutboundTrunkObjectGoneError) return null;
      throw error;
    }
  }

  async create(spec: CarrierApplicationDesiredSpec): Promise<{ id: string }> {
    const body = await this.call(() => this.api.request("POST", "/Application/", { body: { app_name: spec.name, ...this.settings(spec) } }));
    const id = body !== null && typeof body === "object" ? appId(body as Record<string, unknown>) : null;
    if (!id) throw new OutboundTrunkObjectGoneError();
    return { id };
  }

  async update(id: string, spec: CarrierApplicationDesiredSpec): Promise<void> {
    await this.call(() => this.api.request("POST", `/Application/${encodeURIComponent(id)}/`, { body: this.settings(spec) }));
  }

  async delete(id: string): Promise<void> {
    try {
      await this.call(() => this.api.request("DELETE", `/Application/${encodeURIComponent(id)}/`));
    } catch (error) {
      if (!(error instanceof OutboundTrunkObjectGoneError)) throw error;
    }
  }

  private settings(spec: CarrierApplicationDesiredSpec) {
    const urls = plivoApplicationUrls(spec);
    return {
      answer_url: urls.answer,
      answer_method: "POST",
      hangup_url: urls.hangup,
      hangup_method: "POST",
      fallback_answer_url: "",
    };
  }

  private async call(operation: () => Promise<unknown>): Promise<unknown> {
    try {
      return await operation();
    } catch (error) {
      throw classifyProviderFailure("carrier", error, "carrier_request_refused");
    }
  }
}
