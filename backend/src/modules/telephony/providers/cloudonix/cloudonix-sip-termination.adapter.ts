import {
  classifyProviderFailure,
  OutboundTrunkUnavailableError,
  type CloudonixTerminationPort,
} from "../../outbound/outbound-trunk.port.js";
import type { ProviderApiOptions } from "../http/provider-api.js";
import { CloudonixApi } from "./cloudonix-api.js";
import type { CloudonixCredentials } from "./cloudonix-credentials.js";

/** What an auto alias may be: a DNS label, as Cloudonix issues them (UUID-shaped in practice). */
const ALIAS_PATTERN = /^[a-z0-9]([a-z0-9-]{6,62}[a-z0-9])$/;

/**
 * The domain's auto alias, from `GET /customers/self/domains/{domain}` (its `aliases`, `type:
 * "auto"`). Read-only: Acalys never creates, changes or deletes an alias. Exactly one auto alias
 * is expected; two are ambiguity and an unreadable one is unavailability, never a guess.
 */
export class CloudonixSipTerminationAdapter implements CloudonixTerminationPort {
  private readonly api: CloudonixApi;

  constructor(credentials: CloudonixCredentials, options: ProviderApiOptions = {}) {
    this.api = new CloudonixApi(credentials, options);
  }

  async inboundAlias(): Promise<string | null> {
    let body: unknown;
    try {
      body = await this.api.request("GET", this.api.domain(""));
    } catch (error) {
      throw classifyProviderFailure("carrier", error, "carrier_request_refused");
    }
    const aliases = (body as { aliases?: unknown } | null)?.aliases;
    if (aliases === undefined || aliases === null) return null;
    if (!Array.isArray(aliases)) throw new OutboundTrunkUnavailableError("carrier");
    const auto = aliases.filter((entry): entry is Record<string, unknown> =>
      entry !== null && typeof entry === "object" && (entry as Record<string, unknown>).type === "auto"
      && (entry as Record<string, unknown>).active !== false && (entry as Record<string, unknown>).deletedAt == null);
    if (auto.length === 0) return null;
    if (auto.length > 1) throw new OutboundTrunkUnavailableError("carrier");
    const alias = typeof auto[0]!.alias === "string" ? auto[0]!.alias.toLowerCase().replace(/\.sip\.cloudonix\.net$/, "") : "";
    if (!ALIAS_PATTERN.test(alias)) throw new OutboundTrunkUnavailableError("carrier");
    return alias;
  }
}
