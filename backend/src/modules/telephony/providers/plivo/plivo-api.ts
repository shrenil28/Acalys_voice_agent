import { ProviderApi, type ProviderApiOptions } from "../http/provider-api.js";
import type { PlivoCredentials } from "./plivo-credentials.js";

/** The Plivo REST API for one account: `/v1/Account/{auth_id}/…`, HTTP basic auth. */
export const PLIVO_API_ORIGIN = "https://api.plivo.com";

export class PlivoApi extends ProviderApi {
  constructor(credentials: PlivoCredentials, options: ProviderApiOptions = {}) {
    super(
      { authorization: `Basic ${Buffer.from(`${credentials.authId}:${credentials.authToken}`, "utf8").toString("base64")}` },
      `${PLIVO_API_ORIGIN}/v1/Account/${encodeURIComponent(credentials.authId)}`,
      options,
    );
  }
}
