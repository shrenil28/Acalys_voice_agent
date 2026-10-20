import {
  ProviderApi,
  ProviderApiError,
  telnyxData,
  telnyxList,
  type ProviderApiOptions,
  type ProviderFetch,
} from "../http/provider-api.js";

/** The Telnyx REST API: the shared bounded client with Telnyx's bearer-key authentication. */
export const TELNYX_API_BASE_URL = "https://api.telnyx.com/v2";

export type TelnyxFetch = ProviderFetch;
export type TelnyxApiOptions = ProviderApiOptions;
export { ProviderApiError as TelnyxApiError, telnyxData, telnyxList };

export class TelnyxApi extends ProviderApi {
  constructor(apiKey: string, options: TelnyxApiOptions = {}) {
    super({ authorization: `Bearer ${apiKey}` }, TELNYX_API_BASE_URL, options);
  }
}
