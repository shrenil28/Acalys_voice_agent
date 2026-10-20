import { classifyCredentialProbeStatus, type CarrierCredentialVerificationOutcome } from "../credential-probe.js";
import type { CarrierCredentialValidationPort } from "../twilio/twilio-credential-validation.adapter.js";
import { ProviderApiError, type ProviderApiOptions } from "../http/provider-api.js";
import { VobizApi } from "./vobiz-api.js";
import type { VobizCredentials } from "./vobiz-credentials.js";

/**
 * Read-only Vobiz probe: `GET /auth/me`, the authenticated account's own details. The account
 * must be the one the Auth ID names. The response also echoes a secret, so only `auth_id` and
 * `enabled` are read from it and nothing else is kept.
 */
export class VobizCredentialValidationAdapter implements CarrierCredentialValidationPort {
  private readonly api: VobizApi;

  constructor(private readonly credentials: VobizCredentials, options: ProviderApiOptions = {}) {
    this.api = new VobizApi(credentials, options);
  }

  async verify(): Promise<CarrierCredentialVerificationOutcome> {
    let authId: unknown;
    let enabled: unknown;
    try {
      const body = await this.api.request("GET", "/auth/me") as { auth_id?: unknown; enabled?: unknown } | null;
      authId = body?.auth_id;
      enabled = body?.enabled;
    } catch (error) {
      return classifyCredentialProbeStatus(error instanceof ProviderApiError ? error.status : null);
    }
    if (typeof authId !== "string") return { outcome: "inconclusive", failureCode: "provider_unexpected_response" };
    if (authId !== this.credentials.authId) return { outcome: "rejected", failureCode: "provider_account_mismatch" };
    // A suspended account authenticates but can carry no calls.
    return enabled === false ? { outcome: "rejected", failureCode: "provider_account_disabled" } : { outcome: "valid" };
  }
}
