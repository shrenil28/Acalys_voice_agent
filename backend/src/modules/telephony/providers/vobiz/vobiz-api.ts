import { ProviderApi, type ProviderApiOptions } from "../http/provider-api.js";
import type { VobizCredentials } from "./vobiz-credentials.js";

/**
 * The Vobiz REST API for one account. Plivo-shaped paths under `/api/v1/Account/{auth_id}/…`,
 * but authenticated by `X-Auth-ID` and `X-Auth-Token` headers rather than basic auth, and with a
 * few account-agnostic routes (`/auth/me`) outside the account prefix -- so the base here is
 * `/api/v1` and callers name the account path through `account()`.
 */
export const VOBIZ_API_ORIGIN = "https://api.vobiz.ai";

export class VobizApi extends ProviderApi {
  private readonly accountPath: string;

  constructor(credentials: VobizCredentials, options: ProviderApiOptions = {}) {
    super(
      { "x-auth-id": credentials.authId, "x-auth-token": credentials.authToken },
      `${VOBIZ_API_ORIGIN}/api/v1`,
      options,
    );
    this.accountPath = `/Account/${encodeURIComponent(credentials.authId)}`;
  }

  /** A path under this account, e.g. `account("/Application/")`. */
  account(path: string): string {
    return `${this.accountPath}${path}`;
  }
}
