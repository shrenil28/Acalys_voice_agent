import { ProviderApi, type ProviderApiOptions } from "../http/provider-api.js";
import type { ExotelCredentials, ExotelRegion } from "./exotel-credentials.js";

/**
 * The Exotel REST API for one account.
 *
 * One host per cluster, basic auth with the API key and token. Exotel serves three path families
 * from it: the classic voice API (`/v1/Accounts/{sid}/…`, `.json` for JSON), ExoPhone management
 * (`/v2_beta/Accounts/{sid}/…`) and the Dynamic SIP Trunking API (`/v2/accounts/{sid}/…`, lower
 * case). `v1()`, `v2beta()` and `v2()` name a path in each.
 */
export const EXOTEL_API_ORIGINS: Readonly<Record<ExotelRegion, string>> = {
  mumbai: "https://api.in.exotel.com",
  singapore: "https://api.exotel.com",
};

export class ExotelApi extends ProviderApi {
  private readonly sid: string;

  constructor(credentials: ExotelCredentials, options: ProviderApiOptions = {}) {
    super(
      {
        authorization: `Basic ${Buffer.from(`${credentials.apiKey}:${credentials.apiToken}`, "utf8").toString("base64")}`,
      },
      EXOTEL_API_ORIGINS[credentials.region],
      options,
    );
    this.sid = encodeURIComponent(credentials.accountSid);
  }

  /** A classic voice API path for this account, e.g. `v1("/Balance.json")`. */
  v1(path: string): string {
    return `/v1/Accounts/${this.sid}${path}`;
  }

  /** An ExoPhone management path for this account, e.g. `v2beta("/IncomingPhoneNumbers")`. */
  v2beta(path: string): string {
    return `/v2_beta/Accounts/${this.sid}${path}`;
  }

  /** A Dynamic SIP Trunking path for this account, e.g. `v2("/trunks")`. */
  v2(path: string): string {
    return `/v2/accounts/${this.sid}${path}`;
  }
}
