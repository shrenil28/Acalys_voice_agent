import { classifyCredentialProbeStatus, type CarrierCredentialVerificationOutcome } from "../credential-probe.js";
import type { CarrierCredentialValidationPort } from "../twilio/twilio-credential-validation.adapter.js";
import { TelnyxApi, TelnyxApiError, telnyxData, type TelnyxApiOptions } from "./telnyx-api.js";
import type { TelnyxCredentials } from "./telnyx-credentials.js";

/**
 * Read-only Telnyx credential probe: the account balance, which every working API key can read
 * and which changes nothing.
 *
 * It proves the API key. It cannot prove the public key: Telnyx exposes no API that returns it,
 * so a key pasted from the wrong account is only discovered when that account's webhooks fail
 * to verify. The schema has already refused anything that is not an Ed25519 public key.
 */
export class TelnyxCredentialValidationAdapter implements CarrierCredentialValidationPort {
  private readonly api: TelnyxApi;

  constructor(credentials: TelnyxCredentials, options: TelnyxApiOptions = {}) {
    this.api = new TelnyxApi(credentials.apiKey, options);
  }

  async verify(): Promise<CarrierCredentialVerificationOutcome> {
    let body: unknown;
    try {
      body = await this.api.request("GET", "/balance");
    } catch (error) {
      return classifyCredentialProbeStatus(error instanceof TelnyxApiError ? error.status : null);
    }
    return telnyxData(body)?.record_type === "balance"
      ? { outcome: "valid" }
      : { outcome: "inconclusive", failureCode: "provider_unexpected_response" };
  }
}
