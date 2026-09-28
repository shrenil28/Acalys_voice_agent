import { classifyCredentialProbeStatus, type CarrierCredentialVerificationOutcome } from "../credential-probe.js";
import type { CarrierCredentialValidationPort } from "../twilio/twilio-credential-validation.adapter.js";
import { ProviderApiError, type ProviderApiOptions } from "../http/provider-api.js";
import { ExotelApi } from "./exotel-api.js";
import type { ExotelCredentials } from "./exotel-credentials.js";

/**
 * Read-only Exotel probe: `GET /v1/Accounts/{sid}/Balance.json`, the account's own wallet.
 *
 * The answer must name the account the credentials claim. Exotel answers 404 when the SID is
 * not an account these keys can read, which is as authoritative as a 401: no call could ever be
 * carried with this pair. Only `Account.AccountSid` is read; the balance itself is not kept.
 */
export class ExotelCredentialValidationAdapter implements CarrierCredentialValidationPort {
  private readonly api: ExotelApi;

  constructor(private readonly credentials: ExotelCredentials, options: ProviderApiOptions = {}) {
    this.api = new ExotelApi(credentials, options);
  }

  async verify(): Promise<CarrierCredentialVerificationOutcome> {
    let accountSid: unknown;
    try {
      const body = await this.api.request("GET", this.api.v1("/Balance.json")) as { Account?: { AccountSid?: unknown } } | null;
      accountSid = body?.Account?.AccountSid;
    } catch (error) {
      const status = error instanceof ProviderApiError ? error.status : null;
      if (status === 404) return { outcome: "rejected", failureCode: "provider_account_mismatch" };
      return classifyCredentialProbeStatus(status);
    }
    if (typeof accountSid !== "string") return { outcome: "inconclusive", failureCode: "provider_unexpected_response" };
    // The SID is also a DNS label (`{sid}.pstn.exotel.com`), so it cannot name two accounts
    // that differ only in case; a customer typing it in another case is the same account.
    if (accountSid.toLowerCase() !== this.credentials.accountSid.toLowerCase()) {
      return { outcome: "rejected", failureCode: "provider_account_mismatch" };
    }
    return { outcome: "valid" };
  }
}
