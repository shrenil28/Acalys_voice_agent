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
import { VobizApi } from "./vobiz-api.js";
import type { VobizCredentials } from "./vobiz-credentials.js";

/**
 * The Vobiz application Acalys owns in a customer's account: the answer and hangup URLs every
 * number attached to it calls. Settings Acalys requires, reported as drift when changed:
 *
 * - answer and hangup at Acalys' routes, both POST;
 * - no fallback answer URL: a failed answer must not hand the call to whatever a previous vendor
 *   left there;
 * - enabled, and never the account's default application for new numbers or endpoints, nor
 *   reachable directly by its public SIP URI -- calls arrive only on numbers Acalys attached.
 */
export const VOBIZ_APPLICATION_SETTINGS_VERSION = "vobiz-app.v1";

const PAGE = 100;
/** 5,000 applications. A scan that cannot finish cannot prove there is no owned application. */
const MAX_PAGES = 50;

export function vobizApplicationUrls(spec: CarrierApplicationDesiredSpec) {
  return { answer: `${spec.eventsUrl}/answer`, hangup: `${spec.eventsUrl}/hangup`, dial: `${spec.eventsUrl}/dial` };
}

export function vobizApplicationDrift(remote: Record<string, unknown>, spec: CarrierApplicationDesiredSpec): string[] {
  const urls = vobizApplicationUrls(spec);
  const drift: string[] = [];
  if (remote.app_name !== spec.name) drift.push("name");
  if (remote.answer_url !== urls.answer) drift.push("answer_url");
  if (String(remote.answer_method ?? "").toUpperCase() !== "POST") drift.push("answer_method");
  if (remote.hangup_url !== urls.hangup) drift.push("hangup_url");
  if (String(remote.hangup_method ?? "").toUpperCase() !== "POST") drift.push("hangup_method");
  if ((remote.fallback_answer_url ?? "") !== "") drift.push("fallback_url");
  if (remote.enabled === false) drift.push("enabled");
  if (remote.default_app === true || remote.default_number_app === true || remote.default_endpoint_app === true) drift.push("default_app");
  if (remote.public_uri === true) drift.push("public_uri");
  return drift;
}

function appId(remote: Record<string, unknown>): string | null {
  const id = remote.app_id;
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : typeof id === "number" && Number.isSafeInteger(id) ? String(id) : null;
}

function objects(body: unknown): Record<string, unknown>[] {
  const list = (body as { objects?: unknown } | null)?.objects;
  if (!Array.isArray(list)) throw new OutboundTrunkUnavailableError("carrier");
  return list.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object");
}

export class VobizApplicationAdapter implements CarrierApplicationPort {
  private readonly api: VobizApi;

  constructor(credentials: VobizCredentials, options: ProviderApiOptions = {}) {
    this.api = new VobizApi(credentials, options);
  }

  async find(spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null> {
    // Vobiz's list has no name filter: every application is read and only the exact name claims.
    const owned: Record<string, unknown>[] = [];
    let complete = false;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const batch = objects(await this.call(() => this.api.request("GET", this.api.account("/Application/"), {
        query: { limit: String(PAGE), offset: String(page * PAGE) },
      })));
      owned.push(...batch.filter((entry) => entry.app_name === spec.name));
      if (batch.length < PAGE) {
        complete = true;
        break;
      }
    }
    if (!complete) throw new OutboundTrunkUnavailableError("carrier");
    if (owned.length > 1) throw new OutboundTrunkAmbiguityError("carrier_application_duplicated");
    const found = owned[0];
    const id = found ? appId(found) : null;
    return found && id ? { id, drift: vobizApplicationDrift(found, spec) } : null;
  }

  async get(id: string, spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null> {
    try {
      const body = await this.call(() => this.api.request("GET", this.api.account(`/Application/${encodeURIComponent(id)}/`)));
      const remote = body !== null && typeof body === "object" ? body as Record<string, unknown> : null;
      return remote ? { id, drift: vobizApplicationDrift(remote, spec) } : null;
    } catch (error) {
      if (error instanceof OutboundTrunkObjectGoneError) return null;
      throw error;
    }
  }

  async create(spec: CarrierApplicationDesiredSpec): Promise<{ id: string }> {
    const body = await this.call(() => this.api.request("POST", this.api.account("/Application/"), {
      body: { app_name: spec.name, ...this.settings(spec) },
    }));
    const id = body !== null && typeof body === "object" ? appId(body as Record<string, unknown>) : null;
    if (!id) throw new OutboundTrunkObjectGoneError();
    return { id };
  }

  async update(id: string, spec: CarrierApplicationDesiredSpec): Promise<void> {
    await this.call(() => this.api.request("POST", this.api.account(`/Application/${encodeURIComponent(id)}/`), {
      body: { app_name: spec.name, ...this.settings(spec) },
    }));
  }

  async delete(id: string): Promise<void> {
    try {
      await this.call(() => this.api.request("DELETE", this.api.account(`/Application/${encodeURIComponent(id)}/`)));
    } catch (error) {
      if (!(error instanceof OutboundTrunkObjectGoneError)) throw error;
    }
  }

  private settings(spec: CarrierApplicationDesiredSpec) {
    const urls = vobizApplicationUrls(spec);
    return {
      answer_url: urls.answer,
      answer_method: "POST",
      hangup_url: urls.hangup,
      hangup_method: "POST",
      fallback_answer_url: null,
      enabled: true,
      default_app: false,
      default_number_app: false,
      default_endpoint_app: false,
      public_uri: false,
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
