import {
  classifyProviderFailure,
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
  OutboundTrunkUnavailableError,
  type VobizCredentialObservation,
  type VobizTerminationPort,
  type VobizTrunkObservation,
} from "../../outbound/outbound-trunk.port.js";
import type { ProviderApiOptions } from "../http/provider-api.js";
import { VobizApi } from "./vobiz-api.js";
import type { VobizCredentials } from "./vobiz-credentials.js";

const PAGE = 100;
/** A listing that cannot finish cannot prove an owned object is absent: it fails closed. */
const MAX_PAGES = 50;
/** Used only when the account does not report its own ceiling. Vobiz's default account limit. */
const FALLBACK_CONCURRENCY = 10;

function objects(body: unknown): Record<string, unknown>[] {
  const list = (body as { objects?: unknown } | null)?.objects;
  if (!Array.isArray(list)) throw new OutboundTrunkUnavailableError("carrier");
  return list.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object");
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function trunk(remote: Record<string, unknown>): VobizTrunkObservation {
  return {
    id: text(remote.trunk_id),
    name: text(remote.name),
    domain: text(remote.trunk_domain).toLowerCase(),
    enabled: text(remote.trunk_status).toLowerCase() === "active" && remote.enabled !== false,
    direction: text(remote.trunk_direction).toLowerCase(),
  };
}

/**
 * Vobiz SIP trunking for outbound calls: one trunk per binding (its `<trunk_id>.sip.vobiz.ai`
 * domain is what LiveKit dials) and one digest credential per generation. Credentials carry no
 * name, so a credential is Acalys' only by its username, which the binding derives.
 */
export class VobizSipTerminationAdapter implements VobizTerminationPort {
  private readonly api: VobizApi;

  constructor(credentials: VobizCredentials, options: ProviderApiOptions = {}) {
    this.api = new VobizApi(credentials, options);
  }

  async findTrunk(name: string): Promise<VobizTrunkObservation | null> {
    const owned = (await this.all(this.api.account("/trunks"))).filter((entry) => entry.name === name);
    if (owned.length > 1) throw new OutboundTrunkAmbiguityError("carrier_trunk_duplicated");
    const found = owned[0] ? trunk(owned[0]) : null;
    if (found && (!/^[A-Za-z0-9-]{1,128}$/.test(found.id) || !found.domain.endsWith(".sip.vobiz.ai"))) {
      throw new OutboundTrunkUnavailableError("carrier");
    }
    return found;
  }

  async createTrunk(input: { name: string }): Promise<{ id: string }> {
    const body = await this.call(() => this.api.request("POST", this.api.account("/trunks"), {
      body: { name: input.name, trunk_type: "OUTBOUND", max_concurrent_calls: FALLBACK_CONCURRENCY },
    }));
    const id = text((body as Record<string, unknown> | null)?.trunk_id);
    if (!id) throw new OutboundTrunkObjectGoneError();
    // Raise the new trunk to what the account may carry; a failure leaves Vobiz's default.
    const ceiling = await this.accountConcurrency();
    if (ceiling !== FALLBACK_CONCURRENCY) {
      await this.call(() => this.api.request("PUT", this.api.account(`/trunks/${encodeURIComponent(id)}`), {
        body: { name: input.name, max_concurrent_calls: ceiling, enabled: true },
      })).catch(() => undefined);
    }
    return { id };
  }

  async repairTrunk(id: string, input: { name: string }): Promise<void> {
    // A replace, not a patch: the concurrency the customer chose is read and sent back unchanged.
    const current = await this.call(() => this.api.request("GET", this.api.account(`/trunks/${encodeURIComponent(id)}`)));
    const limit = (current as Record<string, unknown> | null)?.concurrent_calls_limit;
    await this.call(() => this.api.request("PUT", this.api.account(`/trunks/${encodeURIComponent(id)}`), {
      body: {
        name: input.name,
        max_concurrent_calls: typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? limit : FALLBACK_CONCURRENCY,
        enabled: true,
      },
    }));
  }

  async deleteTrunk(id: string): Promise<void> {
    await this.call(() => this.api.request("DELETE", this.api.account(`/trunks/${encodeURIComponent(id)}`)));
  }

  async listCredentials(usernamePrefix: string): Promise<VobizCredentialObservation[]> {
    return (await this.all(this.api.account("/trunks/credentials")))
      .filter((entry) => text(entry.username).startsWith(usernamePrefix))
      .map((entry) => ({ id: text(entry.id), username: text(entry.username), enabled: entry.enabled !== false }))
      .filter((entry) => entry.id !== "");
  }

  async createCredential(input: { username: string; password: string }): Promise<{ id: string }> {
    const body = await this.call(() => this.api.request("POST", this.api.account("/credentials"), { body: input }));
    const id = text((body as Record<string, unknown> | null)?.id);
    if (!id) throw new OutboundTrunkObjectGoneError();
    return { id };
  }

  async setCredentialPassword(id: string, password: string): Promise<void> {
    await this.call(() => this.api.request("PUT", this.api.account(`/credentials/${encodeURIComponent(id)}`), {
      body: { password, enabled: true },
    }));
  }

  async deleteCredential(id: string): Promise<void> {
    await this.call(() => this.api.request("DELETE", this.api.account(`/credentials/${encodeURIComponent(id)}`)));
  }

  private async accountConcurrency(): Promise<number> {
    try {
      const body = await this.api.request("GET", "/auth/me") as { concurrent_calls_limit?: unknown } | null;
      const limit = body?.concurrent_calls_limit;
      return typeof limit === "number" && Number.isInteger(limit) && limit > 0 && limit <= 100_000 ? limit : FALLBACK_CONCURRENCY;
    } catch {
      return FALLBACK_CONCURRENCY;
    }
  }

  private async all(path: string): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const batch = objects(await this.call(() => this.api.request("GET", path, {
        query: { limit: String(PAGE), offset: String(page * PAGE) },
      })));
      rows.push(...batch);
      if (batch.length < PAGE) return rows;
    }
    throw new OutboundTrunkUnavailableError("carrier");
  }

  private async call(operation: () => Promise<unknown>): Promise<unknown> {
    try {
      return await operation();
    } catch (error) {
      throw classifyProviderFailure("carrier", error, "carrier_request_refused");
    }
  }
}
