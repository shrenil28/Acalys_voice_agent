import { classifyCredentialProbeStatus, type CarrierCredentialVerificationOutcome } from "../credential-probe.js";
import type { CarrierCredentialValidationPort } from "../twilio/twilio-credential-validation.adapter.js";
import { ProviderApiError, type ProviderApiOptions } from "../http/provider-api.js";
import { VonageApi } from "./vonage-api.js";
import type { VonageCredentials } from "./vonage-credentials.js";

/**
 * Read-only Vonage probe: `GET /v2/applications?page_size=1`, one page of the account's own
 * applications. Basic auth ties the key to its secret, so a 200 proves the pair; there is no
 * account identity to compare beyond that. The signature secret and SIP trunk credential cannot
 * be probed (Vonage has no read-back for either), so they are validated by shape only.
 */
export class VonageCredentialValidationAdapter implements CarrierCredentialValidationPort {
  private readonly api: VonageApi;

  constructor(credentials: VonageCredentials, options: ProviderApiOptions = {}) {
    this.api = new VonageApi(credentials, options);
  }

  async verify(): Promise<CarrierCredentialVerificationOutcome> {
    let body: unknown;
    try {
      body = await this.api.request("GET", "/v2/applications", { query: { page_size: "1" } });
    } catch (error) {
      return classifyCredentialProbeStatus(error instanceof ProviderApiError ? error.status : null);
    }
    // The list envelope is the proof that this was the Applications API answering.
    const listed = body !== null && typeof body === "object" && ("_embedded" in body || "total_items" in body || "page_size" in body);
    return listed ? { outcome: "valid" } : { outcome: "inconclusive", failureCode: "provider_unexpected_response" };
  }
}
