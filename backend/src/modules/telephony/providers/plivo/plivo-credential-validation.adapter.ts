import { classifyCredentialProbeStatus, type CarrierCredentialVerificationOutcome } from "../credential-probe.js";
import type { CarrierCredentialValidationPort } from "../twilio/twilio-credential-validation.adapter.js";
import { ProviderApiError, type ProviderApiOptions } from "../http/provider-api.js";
import { PlivoApi } from "./plivo-api.js";
import type { PlivoCredentials } from "./plivo-credentials.js";

/**
 * Read-only Plivo probe: the account's own details, which change nothing. The account must be
 * the one the Auth ID names -- a token for some other account is not these credentials.
 */
export class PlivoCredentialValidationAdapter implements CarrierCredentialValidationPort {
  private readonly api: PlivoApi;

  constructor(private readonly credentials: PlivoCredentials, options: ProviderApiOptions = {}) {
    this.api = new PlivoApi(credentials, options);
  }

  async verify(): Promise<CarrierCredentialVerificationOutcome> {
    let body: unknown;
    try {
      body = await this.api.request("GET", "/");
    } catch (error) {
      return classifyCredentialProbeStatus(error instanceof ProviderApiError ? error.status : null);
    }
    const authId = (body as { auth_id?: unknown } | null)?.auth_id;
    if (typeof authId !== "string") return { outcome: "inconclusive", failureCode: "provider_unexpected_response" };
    return authId === this.credentials.authId
      ? { outcome: "valid" }
      : { outcome: "rejected", failureCode: "provider_account_mismatch" };
  }
}
