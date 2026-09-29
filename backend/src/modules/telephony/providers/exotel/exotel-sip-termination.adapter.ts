import {
  classifyProviderFailure,
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
  OutboundTrunkUnavailableError,
  type ExotelCredentialObservation,
  type ExotelTerminationPort,
} from "../../outbound/outbound-trunk.port.js";
import type { ProviderApiOptions } from "../http/provider-api.js";
import { ExotelApi } from "./exotel-api.js";
import type { ExotelCredentials } from "./exotel-credentials.js";
import { exotelData, exotelId, exotelList } from "./exotel-envelope.js";

const PAGE = 50;
/** A listing that cannot finish cannot prove an owned credential is absent: it fails closed. */
const MAX_PAGES = 40;

/**
 * Exotel SIP digest credentials on one trunk (`/v2/accounts/{sid}/trunks/{trunk}/credentials`).
 *
 * Only credentials whose username the binding derived are ever touched: a customer's own
 * credentials on the same trunk (a PBX sharing it) are listed past and left alone.
 */
export class ExotelSipTerminationAdapter implements ExotelTerminationPort {
  private readonly api: ExotelApi;

  constructor(credentials: ExotelCredentials, options: ProviderApiOptions = {}) {
    this.api = new ExotelApi(credentials, options);
  }

  async listCredentials(trunkSid: string, usernamePrefix: string): Promise<ExotelCredentialObservation[]> {
    const owned: ExotelCredentialObservation[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const list = exotelList(await this.call(() => this.api.request("GET", this.path(trunkSid), {
        query: { page_size: String(PAGE), offset: String(page * PAGE) },
      })));
      if (!list) throw new OutboundTrunkUnavailableError("carrier");
      for (const entry of list.items) {
        const username = typeof entry.user_name === "string" ? entry.user_name : "";
        if (!username.startsWith(usernamePrefix)) continue;
        const id = exotelId(entry.id);
        if (!id) throw new OutboundTrunkUnavailableError("carrier");
        owned.push({ id, username });
      }
      if (!list.more || list.items.length < PAGE) {
        const usernames = new Set(owned.map((entry) => entry.username));
        // One username twice is not a credential Acalys can reason about.
        if (usernames.size !== owned.length) throw new OutboundTrunkAmbiguityError("carrier_credential_duplicated");
        return owned;
      }
    }
    throw new OutboundTrunkUnavailableError("carrier");
  }

  async createCredential(
    trunkSid: string,
    input: { username: string; password: string; friendlyName: string },
  ): Promise<{ id: string }> {
    const created = exotelData(await this.call(() => this.api.request("POST", this.path(trunkSid), {
      body: { user_name: input.username, password: input.password, friendly_name: input.friendlyName },
    })));
    const id = created ? exotelId(created.id) : null;
    if (!id) throw new OutboundTrunkObjectGoneError();
    return { id };
  }

  async setCredentialPassword(trunkSid: string, id: string, password: string): Promise<void> {
    await this.call(() => this.api.request("PUT", `${this.path(trunkSid)}/${encodeURIComponent(id)}`, { body: { password } }));
  }

  async deleteCredential(trunkSid: string, id: string): Promise<void> {
    await this.call(() => this.api.request("DELETE", this.path(trunkSid), { query: { id } }));
  }

  private path(trunkSid: string): string {
    return this.api.v2(`/trunks/${encodeURIComponent(trunkSid)}/credentials`);
  }

  private async call(operation: () => Promise<unknown>): Promise<unknown> {
    try {
      return await operation();
    } catch (error) {
      throw classifyProviderFailure("carrier", error, "carrier_request_refused");
    }
  }
}
