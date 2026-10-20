import { ProviderApiError, type ProviderApiOptions } from "../http/provider-api.js";
import { CloudonixApi } from "./cloudonix-api.js";
import type { CloudonixCredentials } from "./cloudonix-credentials.js";

/** A Cloudonix call session, reduced to what confirming a request needs. */
export type CloudonixSession = {
  readonly token: string;
  readonly domain: string;
  /** The voice application URL the session executes. */
  readonly url: string;
  /** `inbound` or `outbound`, lower-cased. */
  readonly direction: string;
  /** Digits only, or "" when absent. */
  readonly destination: string;
  readonly callerId: string;
  /** No end time recorded yet. */
  readonly live: boolean;
};

export type CloudonixSessionLookup =
  | { readonly kind: "found"; readonly session: CloudonixSession }
  | { readonly kind: "absent" };

/** Thrown when Cloudonix could not answer: a retry may, so this is never a refusal. */
export class CloudonixSessionsUnavailableError extends Error {
  constructor() {
    super("Cloudonix could not be asked about the session.");
    this.name = "CloudonixSessionsUnavailableError";
  }
}

const TOKEN_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function cloudonixDigits(value: unknown): string {
  return typeof value === "string" ? value.replace(/[^0-9]/g, "") : typeof value === "number" ? String(value) : "";
}

/** `GET /customers/self/domains/{domain}/sessions/{token}`, read by the account's own key. */
export class CloudonixSessionsApi {
  private readonly api: CloudonixApi;

  constructor(credentials: CloudonixCredentials, options: ProviderApiOptions = {}) {
    this.api = new CloudonixApi(credentials, options);
  }

  async session(token: string): Promise<CloudonixSessionLookup> {
    if (!TOKEN_PATTERN.test(token)) return { kind: "absent" };
    let body: unknown;
    try {
      body = await this.api.request("GET", this.api.domain(`/sessions/${encodeURIComponent(token)}`));
    } catch (error) {
      const status = error instanceof ProviderApiError ? error.status : null;
      if (status === 404) return { kind: "absent" };
      throw new CloudonixSessionsUnavailableError();
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new CloudonixSessionsUnavailableError();
    const remote = body as Record<string, unknown>;
    if (remote.token !== token) throw new CloudonixSessionsUnavailableError();
    const ended = (remote.endTime !== null && remote.endTime !== undefined && remote.endTime !== "")
      || (remote.callEndTime !== null && remote.callEndTime !== undefined && remote.callEndTime !== "");
    return {
      kind: "found",
      session: {
        token,
        domain: typeof remote.domain === "string" ? remote.domain.toLowerCase() : "",
        url: typeof remote.url === "string" ? remote.url : "",
        direction: typeof remote.direction === "string" ? remote.direction.toLowerCase() : "",
        destination: cloudonixDigits(remote.destination),
        callerId: cloudonixDigits(remote.callerId),
        live: !ended,
      },
    };
  }
}
