import { ProviderApi, type ProviderApiOptions } from "../http/provider-api.js";
import type { VonageCredentials } from "./vonage-credentials.js";

/**
 * The Vonage Applications API (`https://api.nexmo.com/v2/applications`), authenticated by basic
 * auth with the API key and secret. Vonage serves numbers from a second host and Voice calls
 * under JWT auth; each gets its own client when its slice needs it.
 */
export const VONAGE_API_ORIGIN = "https://api.nexmo.com";

export function vonageBasicAuth(credentials: VonageCredentials): Readonly<Record<string, string>> {
  return { authorization: `Basic ${Buffer.from(`${credentials.apiKey}:${credentials.apiSecret}`, "utf8").toString("base64")}` };
}

export class VonageApi extends ProviderApi {
  constructor(credentials: VonageCredentials, options: ProviderApiOptions = {}) {
    super(vonageBasicAuth(credentials), VONAGE_API_ORIGIN, options);
  }
}
