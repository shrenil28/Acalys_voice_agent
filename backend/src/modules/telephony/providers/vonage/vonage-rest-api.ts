import { ProviderApi, type ProviderApiOptions } from "../http/provider-api.js";
import { vonageBasicAuth } from "./vonage-api.js";
import type { VonageCredentials } from "./vonage-credentials.js";

/**
 * Vonage's Numbers API lives on `https://rest.nexmo.com`, a different host from the Applications
 * API, with the same basic auth. Its writes are form-encoded and answer 200 with an `error-code`
 * in the body, so callers read that, not the status.
 */
export const VONAGE_REST_ORIGIN = "https://rest.nexmo.com";

export class VonageRestApi extends ProviderApi {
  constructor(credentials: VonageCredentials, options: ProviderApiOptions = {}) {
    super(vonageBasicAuth(credentials), VONAGE_REST_ORIGIN, options);
  }
}
