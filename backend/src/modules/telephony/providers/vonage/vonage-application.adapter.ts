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
import { VonageApi } from "./vonage-api.js";
import type { VonageCredentials } from "./vonage-credentials.js";

/**
 * The Vonage Voice application Acalys owns in a customer's account: the answer and event URLs
 * every number linked to it calls. Settings Acalys requires, reported as drift when changed:
 *
 * - answer and event at Acalys' routes, both POST (a JSON body Vonage signs);
 * - no fallback answer URL: a failed answer must not hand the call to whatever a previous vendor
 *   left there (and Vonage's own answer to "no NCCO" is to drop the call);
 * - signed callbacks on: every request Acalys believes carries Vonage's JWT.
 *
 * Vonage generates a key pair when an application is created and returns the private key once.
 * Acalys never uses it -- it makes no Voice API call that needs an application JWT -- so it is
 * never read from the response and cannot be stored or logged.
 */
export const VONAGE_APPLICATION_SETTINGS_VERSION = "vonage-app.v1";

const PAGE = 100;
/** 5,000 applications. A scan that cannot finish cannot prove there is no owned application. */
const MAX_PAGES = 50;

export function vonageApplicationUrls(spec: CarrierApplicationDesiredSpec) {
  return { answer: `${spec.eventsUrl}/answer`, event: `${spec.eventsUrl}/event` };
}

type Webhook = { address?: unknown; http_method?: unknown } | null | undefined;

function webhookDrift(remote: Webhook, url: string): "url" | "method" | null {
  if (!remote || remote.address !== url) return "url";
  return String(remote.http_method ?? "").toUpperCase() === "POST" ? null : "method";
}

export function vonageApplicationDrift(remote: Record<string, unknown>, spec: CarrierApplicationDesiredSpec): string[] {
  const urls = vonageApplicationUrls(spec);
  const drift: string[] = [];
  if (remote.name !== spec.name) drift.push("name");
  const voice = (remote.capabilities as { voice?: Record<string, unknown> } | null | undefined)?.voice;
  if (!voice || typeof voice !== "object") {
    drift.push("voice_capability");
    return drift;
  }
  const webhooks = (voice.webhooks ?? {}) as Record<string, Webhook>;
  const answer = webhookDrift(webhooks.answer_url, urls.answer);
  if (answer === "url") drift.push("answer_url");
  if (answer === "method") drift.push("answer_method");
  const event = webhookDrift(webhooks.event_url, urls.event);
  if (event === "url") drift.push("event_url");
  if (event === "method") drift.push("event_method");
  const fallback = webhooks.fallback_answer_url;
  if (fallback && typeof fallback === "object" && (fallback.address ?? "") !== "") drift.push("fallback_url");
  // Vonage's default is on; only an explicit `false` turns it off.
  if (voice.signed_callbacks === false) drift.push("signed_callbacks");
  return drift;
}

function applicationId(remote: Record<string, unknown>): string | null {
  const id = remote.id;
  return typeof id === "string" && /^[0-9a-fA-F-]{36}$/.test(id) ? id.toLowerCase() : null;
}

/** The applications on one page of the list envelope, and the page count Vonage reports. */
function listPage(body: unknown): { applications: Record<string, unknown>[]; totalPages: number | null } {
  if (body === null || typeof body !== "object") throw new OutboundTrunkUnavailableError("carrier");
  const envelope = body as { _embedded?: { applications?: unknown } | null; total_pages?: unknown; total_items?: unknown };
  const list = envelope._embedded?.applications;
  // An account with no applications has no `_embedded` at all; that is a proof of none only when
  // Vonage says the total is zero.
  if (list === undefined && envelope.total_items !== 0) throw new OutboundTrunkUnavailableError("carrier");
  if (list !== undefined && !Array.isArray(list)) throw new OutboundTrunkUnavailableError("carrier");
  return {
    applications: (list ?? []).filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object"),
    totalPages: typeof envelope.total_pages === "number" && Number.isSafeInteger(envelope.total_pages) ? envelope.total_pages : null,
  };
}

export class VonageApplicationAdapter implements CarrierApplicationPort {
  private readonly api: VonageApi;

  constructor(credentials: VonageCredentials, options: ProviderApiOptions = {}) {
    this.api = new VonageApi(credentials, options);
  }

  async find(spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null> {
    // Vonage's list has no name filter: every application is read and only the exact name claims.
    const owned: Record<string, unknown>[] = [];
    let complete = false;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const batch = listPage(await this.call(() => this.api.request("GET", "/v2/applications", {
        query: { page_size: String(PAGE), page: String(page) },
      })));
      owned.push(...batch.applications.filter((entry) => entry.name === spec.name));
      if (batch.applications.length < PAGE || (batch.totalPages !== null && page >= batch.totalPages)) {
        complete = true;
        break;
      }
    }
    if (!complete) throw new OutboundTrunkUnavailableError("carrier");
    if (owned.length > 1) throw new OutboundTrunkAmbiguityError("carrier_application_duplicated");
    const found = owned[0];
    const id = found ? applicationId(found) : null;
    return found && id ? { id, drift: vonageApplicationDrift(found, spec) } : null;
  }

  async get(id: string, spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null> {
    try {
      const body = await this.call(() => this.api.request("GET", `/v2/applications/${encodeURIComponent(id)}`));
      const remote = body !== null && typeof body === "object" ? body as Record<string, unknown> : null;
      return remote ? { id, drift: vonageApplicationDrift(remote, spec) } : null;
    } catch (error) {
      if (error instanceof OutboundTrunkObjectGoneError) return null;
      throw error;
    }
  }

  async create(spec: CarrierApplicationDesiredSpec): Promise<{ id: string }> {
    const body = await this.call(() => this.api.request("POST", "/v2/applications", { body: this.settings(spec) }));
    // Only the id is read: the response also carries the one-time private key.
    const id = body !== null && typeof body === "object" ? applicationId(body as Record<string, unknown>) : null;
    if (!id) throw new OutboundTrunkObjectGoneError();
    return { id };
  }

  async update(id: string, spec: CarrierApplicationDesiredSpec): Promise<void> {
    // A full replacement: name and capabilities are all Acalys owns.
    await this.call(() => this.api.request("PUT", `/v2/applications/${encodeURIComponent(id)}`, { body: this.settings(spec) }));
  }

  async delete(id: string): Promise<void> {
    try {
      await this.call(() => this.api.request("DELETE", `/v2/applications/${encodeURIComponent(id)}`));
    } catch (error) {
      if (!(error instanceof OutboundTrunkObjectGoneError)) throw error;
    }
  }

  private settings(spec: CarrierApplicationDesiredSpec) {
    const urls = vonageApplicationUrls(spec);
    return {
      name: spec.name,
      capabilities: {
        voice: {
          webhooks: {
            answer_url: { address: urls.answer, http_method: "POST" },
            event_url: { address: urls.event, http_method: "POST" },
          },
          signed_callbacks: true,
        },
      },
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
