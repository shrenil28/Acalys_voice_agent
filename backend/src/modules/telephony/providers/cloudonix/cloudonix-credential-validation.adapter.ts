import { classifyCredentialProbeStatus, type CarrierCredentialVerificationOutcome } from "../credential-probe.js";
import type { CarrierCredentialValidationPort } from "../twilio/twilio-credential-validation.adapter.js";
import { ProviderApiError, type ProviderApiOptions } from "../http/provider-api.js";
import { CloudonixApi } from "./cloudonix-api.js";
import type { CloudonixCredentials } from "./cloudonix-credentials.js";

/**
 * Read-only Cloudonix probe: `GET /customers/self/domains/{domain}`, the domain itself.
 *
 * The answer must be that domain, by name, and active. A 404 means the key cannot read a domain
 * of that name, which no call could ever be carried through: an authoritative rejection.
 */
export class CloudonixCredentialValidationAdapter implements CarrierCredentialValidationPort {
  private readonly api: CloudonixApi;

  constructor(private readonly credentials: CloudonixCredentials, options: ProviderApiOptions = {}) {
    this.api = new CloudonixApi(credentials, options);
  }

  async verify(): Promise<CarrierCredentialVerificationOutcome> {
    let domain: unknown;
    let active: unknown;
    try {
      const body = await this.api.request("GET", this.api.domain("")) as { domain?: unknown; active?: unknown } | null;
      domain = body?.domain;
      active = body?.active;
    } catch (error) {
      const status = error instanceof ProviderApiError ? error.status : null;
      if (status === 404) return { outcome: "rejected", failureCode: "provider_account_mismatch" };
      return classifyCredentialProbeStatus(status);
    }
    if (typeof domain !== "string") return { outcome: "inconclusive", failureCode: "provider_unexpected_response" };
    if (domain.toLowerCase() !== this.credentials.domain) return { outcome: "rejected", failureCode: "provider_account_mismatch" };
    return active === false ? { outcome: "rejected", failureCode: "provider_account_disabled" } : { outcome: "valid" };
  }
}
