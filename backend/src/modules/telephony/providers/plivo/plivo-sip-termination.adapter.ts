import {
  classifyProviderFailure,
  OutboundTrunkObjectGoneError,
  type PlivoCredentialObservation,
  type PlivoTerminationPort,
  type PlivoTrunkObservation,
} from "../../outbound/outbound-trunk.port.js";
import type { ProviderApiOptions } from "../http/provider-api.js";
import { PlivoApi } from "./plivo-api.js";
import type { PlivoCredentials } from "./plivo-credentials.js";

const PAGE = 20;
/** Far beyond any account Acalys configures; a safety bound on paging, not a limit on owners. */
const MAX_PAGES = 50;

function objects(body: unknown): Record<string, unknown>[] {
  const list = (body as { objects?: unknown } | null)?.objects;
  return Array.isArray(list) ? list.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object") : [];
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : typeof value === "number" ? String(value) : null;
}

/** Plivo Zentrunk outbound termination objects in a customer's account. */
export class PlivoSipTerminationAdapter implements PlivoTerminationPort {
  private readonly api: PlivoApi;

  constructor(credentials: PlivoCredentials, options: ProviderApiOptions = {}) {
    this.api = new PlivoApi(credentials, options);
  }

  async listTrunks(namePrefix: string): Promise<PlivoTrunkObservation[]> {
    const rows = await this.all("/Zentrunk/Trunk/", { trunk_direction: "outbound" });
    return rows.flatMap((row) => {
      const id = text(row.trunk_id);
      const name = typeof row.name === "string" ? row.name : "";
      const domain = text(row.trunk_domain);
      if (!id || !domain || !name.startsWith(namePrefix)) return [];
      return [{
        id, name, domain,
        enabled: row.trunk_status !== "disabled",
        direction: typeof row.trunk_direction === "string" ? row.trunk_direction : "",
        credentialId: text(row.credential_uuid),
      }];
    });
  }

  async createTrunk(input: { name: string; credentialId: string }): Promise<{ id: string }> {
    const body = await this.call(() => this.api.request("POST", "/Zentrunk/Trunk/", {
      body: { name: input.name, trunk_direction: "outbound", trunk_status: "enabled", secure: false, credential_uuid: input.credentialId },
    }));
    const id = text((body as { trunk_id?: unknown } | null)?.trunk_id);
    if (!id) throw new OutboundTrunkObjectGoneError();
    return { id };
  }

  async repairTrunk(id: string, input: { credentialId: string }): Promise<void> {
    await this.call(() => this.api.request("POST", `/Zentrunk/Trunk/${encodeURIComponent(id)}/`, {
      body: { trunk_status: "enabled", trunk_direction: "outbound", credential_uuid: input.credentialId },
    }));
  }

  async deleteTrunk(id: string): Promise<void> {
    await this.call(() => this.api.request("DELETE", `/Zentrunk/Trunk/${encodeURIComponent(id)}/`));
  }

  async listCredentials(namePrefix: string): Promise<PlivoCredentialObservation[]> {
    const rows = await this.all("/Zentrunk/Credential/", {});
    return rows.flatMap((row) => {
      const id = text(row.credential_uuid);
      const name = typeof row.name === "string" ? row.name : "";
      const username = typeof row.username === "string" ? row.username : "";
      return id && name.startsWith(namePrefix) ? [{ id, name, username }] : [];
    });
  }

  async createCredential(input: { name: string; username: string; password: string }): Promise<{ id: string }> {
    const body = await this.call(() => this.api.request("POST", "/Zentrunk/Credential/", {
      body: { name: input.name, username: input.username, password: input.password },
    }));
    const id = text((body as { credential_uuid?: unknown } | null)?.credential_uuid);
    if (!id) throw new OutboundTrunkObjectGoneError();
    return { id };
  }

  async setCredentialPassword(id: string, password: string): Promise<void> {
    await this.call(() => this.api.request("POST", `/Zentrunk/Credential/${encodeURIComponent(id)}/`, { body: { password } }));
  }

  async deleteCredential(id: string): Promise<void> {
    await this.call(() => this.api.request("DELETE", `/Zentrunk/Credential/${encodeURIComponent(id)}/`));
  }

  private async all(path: string, query: Record<string, string>): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const body = await this.call(() => this.api.request("GET", path, {
        query: { ...query, limit: String(PAGE), offset: String(page * PAGE) },
      }));
      const batch = objects(body);
      rows.push(...batch);
      if (batch.length < PAGE) return rows;
    }
    return rows;
  }

  private async call(operation: () => Promise<unknown>): Promise<unknown> {
    try {
      return await operation();
    } catch (error) {
      throw classifyProviderFailure("carrier", error, "carrier_request_refused");
    }
  }
}
