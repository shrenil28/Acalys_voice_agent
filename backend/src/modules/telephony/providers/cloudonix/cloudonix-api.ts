import { ProviderApi, type ProviderApiOptions } from "../http/provider-api.js";
import type { CloudonixCredentials } from "./cloudonix-credentials.js";

/**
 * The Cloudonix REST API for one domain: `https://api.cloudonix.io`, bearer auth with a domain
 * API key. Management paths live under `/customers/self/domains/{domain}/…`; `domain()` names one.
 */
export const CLOUDONIX_API_ORIGIN = "https://api.cloudonix.io";

export class CloudonixApi extends ProviderApi {
  private readonly domainPath: string;

  constructor(credentials: CloudonixCredentials, options: ProviderApiOptions = {}) {
    super({ authorization: `Bearer ${credentials.apiKey}` }, CLOUDONIX_API_ORIGIN, options);
    this.domainPath = `/customers/self/domains/${encodeURIComponent(credentials.domain)}`;
  }

  /** A path under this domain, e.g. `domain("/applications")`; `domain("")` is the domain itself. */
  domain(path: string): string {
    return `${this.domainPath}${path}`;
  }
}
