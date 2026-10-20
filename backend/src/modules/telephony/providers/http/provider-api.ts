/**
 * The one way Acalys talks to a carrier's REST API (Telnyx, Plivo, Vobiz, ...).
 *
 * Plain HTTPS rather than an SDK, held to the same rules as every other provider client here:
 * a bounded timeout, a bounded response, no redirects (the API key must never follow one to
 * another host), and failures that carry only an HTTP status. Carrier error bodies can quote the
 * request that produced them, so no body, message or header ever leaves this file.
 */

export type ProviderFetch = (input: string, init: RequestInit) => Promise<Response>;

export type ProviderApiOptions = {
  readonly fetch?: ProviderFetch;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
};
const DEFAULT_TIMEOUT_MS = 8_000;
/** Far above any object Acalys reads; a larger answer is refused rather than buffered. */
const MAX_RESPONSE_BYTES = 1_048_576;

/**
 * A carrier request failed. `status` is the HTTP status, or null when no response arrived
 * (network failure, timeout, oversized or unreadable body) -- the shape the shared provider
 * failure classifiers already read.
 */
export class ProviderApiError extends Error {
  /**
   * The carrier's NUMERIC error code from a refusal body (Twilio's `code`, such as 21610, or the
   * first of Telnyx's `errors[].code`, such as "40300"), when it sent one. A number from a closed
   * vocabulary, never the carrier's text: that can quote the request. Null when absent or not an
   * integer.
   */
  public carrierCode: number | null = null;

  constructor(public readonly status: number | null) {
    super(status === null ? "The carrier could not be reached." : `The carrier answered ${status}.`);
    this.name = "ProviderApiError";
  }
}

/**
 * A bounded JSON client for one carrier account. `auth` is the carrier's authentication headers
 * (bearer key, basic auth, custom headers); they go on every request and nowhere else.
 */
export class ProviderApi {
  private readonly fetchImpl: ProviderFetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly auth: Readonly<Record<string, string>>,
    defaultBaseUrl: string,
    options: ProviderApiOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = (options.baseUrl ?? defaultBaseUrl).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** The parsed JSON body of a 2xx answer (`null` for an empty one); otherwise throws `ProviderApiError`. */
  async request(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    options: {
      body?: unknown;
      /** A form body. Pairs, for a provider that takes an array as a repeated key (Twilio's `MessageSamples`). */
      form?: Readonly<Record<string, string>> | ReadonlyArray<readonly [string, string]>;
      query?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [name, value] of Object.entries(options.query ?? {})) url.searchParams.set(name, value);
    // A carrier takes a JSON body or a form body (Vonage's Numbers API), never both.
    const encoded = options.form !== undefined
      ? { contentType: "application/x-www-form-urlencoded", body: new URLSearchParams(options.form as Array<[string, string]> | Record<string, string>).toString() }
      : options.body !== undefined
        ? { contentType: "application/json", body: JSON.stringify(options.body) }
        : null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(url.toString(), {
          method,
          headers: {
            ...this.auth,
            accept: "application/json",
            ...(encoded === null ? {} : { "content-type": encoded.contentType }),
          },
          ...(encoded === null ? {} : { body: encoded.body }),
          redirect: "error",
          signal: controller.signal,
        });
      } catch {
        throw new ProviderApiError(null);
      }
      if (response.status < 200 || response.status >= 300) {
        const refusal = new ProviderApiError(response.status);
        refusal.carrierCode = await carrierCodeOf(response);
        throw refusal;
      }
      const text = await readBounded(response);
      if (text === null) throw new ProviderApiError(null);
      if (text.trim() === "") return null;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new ProviderApiError(null);
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}

/**
 * A refusal body's integer code, read bounded: a top-level numeric `code` (Twilio), else the first
 * `errors[].code` written as digits (Telnyx). Everything else in it is discarded unread.
 */
async function carrierCodeOf(response: Response): Promise<number | null> {
  try {
    const text = await readBounded(response);
    if (!text) return null;
    const body = JSON.parse(text) as { code?: unknown; errors?: unknown; RestException?: { Code?: unknown } } | null;
    // Exotel nests its numeric code: `{"RestException": {"Status": 400, "Code": 40205, ...}}`.
    const code = body?.code ?? body?.RestException?.Code;
    if (typeof code === "number") return Number.isInteger(code) && code > 0 && code < 1_000_000 ? code : null;
    if (body?.RestException && typeof code === "string" && /^[1-9][0-9]{0,5}$/.test(code)) return Number(code);
    const first = Array.isArray(body?.errors) ? (body!.errors as unknown[])[0] as { code?: unknown } | undefined : undefined;
    return typeof first?.code === "string" && /^[1-9][0-9]{0,5}$/.test(first.code) ? Number(first.code) : null;
  } catch {
    return null;
  }
}

/** The body as text, or null when it exceeds the bound or cannot be read. */
async function readBounded(response: Response): Promise<string | null> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** `data` of a JSON:API-style envelope (Telnyx) when it is an object, else null. Never throws. */
export function telnyxData(body: unknown): Record<string, unknown> | null {
  const data = (body as { data?: unknown } | null)?.data;
  return data !== null && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
}

/** `data` of a JSON:API-style list envelope (Telnyx), keeping only object entries. Never throws. */
export function telnyxList(body: unknown): Record<string, unknown>[] {
  const data = (body as { data?: unknown } | null)?.data;
  return Array.isArray(data)
    ? data.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object")
    : [];
}
