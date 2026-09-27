/**
 * The one way Acalys talks to the Telnyx REST API.
 *
 * Plain HTTPS rather than an SDK, held to the same rules as every other provider client here:
 * a bounded timeout, a bounded response, no redirects (the API key must never follow one to
 * another host), and failures that carry only an HTTP status. Telnyx error bodies can quote the
 * request that produced them, so no body, message or header ever leaves this file.
 */

export type TelnyxFetch = (input: string, init: RequestInit) => Promise<Response>;

export type TelnyxApiOptions = {
  readonly fetch?: TelnyxFetch;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
};

export const TELNYX_API_BASE_URL = "https://api.telnyx.com/v2";
const DEFAULT_TIMEOUT_MS = 8_000;
/** Far above any object Acalys reads; a larger answer is refused rather than buffered. */
const MAX_RESPONSE_BYTES = 1_048_576;

/**
 * A Telnyx request failed. `status` is the HTTP status, or null when no response arrived
 * (network failure, timeout, oversized or unreadable body) -- the shape the shared provider
 * failure classifiers already read.
 */
export class TelnyxApiError extends Error {
  constructor(public readonly status: number | null) {
    super(status === null ? "Telnyx could not be reached." : `Telnyx answered ${status}.`);
    this.name = "TelnyxApiError";
  }
}

export class TelnyxApi {
  private readonly fetchImpl: TelnyxFetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly apiKey: string, options: TelnyxApiOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrl = (options.baseUrl ?? TELNYX_API_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** The parsed JSON body of a 2xx answer (`null` for an empty one); otherwise throws `TelnyxApiError`. */
  async request(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    options: { body?: unknown; query?: Readonly<Record<string, string>> } = {},
  ): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [name, value] of Object.entries(options.query ?? {})) url.searchParams.set(name, value);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(url.toString(), {
          method,
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            accept: "application/json",
            ...(options.body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
          redirect: "error",
          signal: controller.signal,
        });
      } catch {
        throw new TelnyxApiError(null);
      }
      if (response.status < 200 || response.status >= 300) {
        await response.body?.cancel().catch(() => undefined);
        throw new TelnyxApiError(response.status);
      }
      const text = await readBounded(response);
      if (text === null) throw new TelnyxApiError(null);
      if (text.trim() === "") return null;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new TelnyxApiError(null);
      }
    } finally {
      clearTimeout(timeout);
    }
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

/** `data` of a Telnyx envelope when it is an object, else null. Never throws. */
export function telnyxData(body: unknown): Record<string, unknown> | null {
  const data = (body as { data?: unknown } | null)?.data;
  return data !== null && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
}

/** `data` of a Telnyx list envelope, keeping only object entries. Never throws. */
export function telnyxList(body: unknown): Record<string, unknown>[] {
  const data = (body as { data?: unknown } | null)?.data;
  return Array.isArray(data)
    ? data.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object")
    : [];
}
