export type ApiErrorPayload = {
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
    requestId?: string;
    retryable?: boolean;
  };
};

export class AcalysApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly requestId?: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "AcalysApiError";
  }
}

export type ApiMeta<T> = {
  data: T;
  headers: Headers;
  etag?: string;
  requestId?: string;
};

const BASE = (process.env.NEXT_PUBLIC_ACALYS_DASHBOARD_API_URL ?? "/api/acalys").replace(/\/$/, "");
const REQUEST_TIMEOUT_MS = boundedNumber(
  process.env.NEXT_PUBLIC_ACALYS_DASHBOARD_API_TIMEOUT_MS,
  20_000,
  1_000,
  120_000,
);
const MAX_GET_ATTEMPTS = 3;

function url(path: string): string {
  return `${BASE}${path.startsWith("/") ? path : `/${path}`}`;
}

async function decode<T>(response: Response): Promise<ApiMeta<T>> {
  const meta = {
    headers: response.headers,
    etag: response.headers.get("etag") ?? undefined,
    requestId: response.headers.get("x-request-id") ?? undefined,
  };

  if (response.status === 204) return { data: undefined as T, ...meta };

  const type = response.headers.get("content-type") ?? "";
  let body: unknown;
  try {
    body = type.includes("json") ? await response.json() : await response.text();
  } catch {
    body = undefined;
  }

  if (!response.ok) {
    const payload = body as ApiErrorPayload;
    if (response.status === 401 && typeof window !== "undefined") {
      window.dispatchEvent(new Event("acalys:session-invalidated"));
    }
    throw new AcalysApiError(
      response.status,
      payload?.error?.code ?? "HTTP_ERROR",
      payload?.error?.message ?? `Request failed (${response.status})`,
      payload?.error?.details,
      payload?.error?.requestId ?? meta.requestId,
      Boolean(payload?.error?.retryable),
    );
  }

  return { data: body as T, ...meta };
}

async function requestMeta<T>(path: string, init: RequestInit = {}): Promise<ApiMeta<T>> {
  const method = (init.method ?? "GET").toUpperCase();
  const attempts = method === "GET" ? MAX_GET_ATTEMPTS : 1;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timeout = globalThis.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const headers = new Headers(init.headers);

    if (init.body && !headers.has("content-type") && !(init.body instanceof FormData) && !(init.body instanceof Blob)) {
      headers.set("content-type", "application/json");
    }
    if (!headers.has("x-request-id")) headers.set("x-request-id", `web_${crypto.randomUUID()}`);
    if (method === "POST" && !headers.has("idempotency-key")) {
      headers.set("idempotency-key", `webop_${crypto.randomUUID()}`);
    }

    try {
      const response = await fetch(url(path), {
        ...init,
        headers,
        cache: "no-store",
        credentials: "include",
        signal: mergeSignals(init.signal, controller.signal),
      });

      if (method === "GET" && attempt < attempts && [429, 502, 503, 504].includes(response.status)) {
        await sleep(retryAfterMs(response, attempt));
        continue;
      }

      return await decode<T>(response);
    } catch (error) {
      if (error instanceof AcalysApiError) throw error;
      if ((error as Error)?.name === "AbortError") {
        // Only OUR timeout aborts `controller`. Any other abort came from the caller, which
        // cancelled the request on purpose -- a view unmounting, a newer query superseding an
        // older one -- and that is not a failure to report. Rethrowing the abort unchanged is
        // what lets a caller keep recognising its own cancellation by name; relabelling it as
        // a 504 told users the API had timed out when nothing had even been asked of it. It is
        // also not retried: nobody is waiting for the answer.
        if (!controller.signal.aborted) throw error;
        if (attempt < attempts && method === "GET") {
          await sleep(backoffMs(attempt));
          continue;
        }
        throw new AcalysApiError(
          504,
          "CLIENT_TIMEOUT",
          "The dashboard API did not respond in time",
          undefined,
          undefined,
          true,
        );
      }
      // A transport failure on a request the caller has already cancelled is not worth a
      // second attempt either, whatever shape the rejection arrived in.
      if (attempt < attempts && method === "GET" && !init.signal?.aborted) {
        await sleep(backoffMs(attempt));
        continue;
      }
      throw error;
    } finally {
      globalThis.clearTimeout(timeout);
    }
  }

  throw new AcalysApiError(503, "API_UNAVAILABLE", "The dashboard API is unavailable", undefined, undefined, true);
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  return (await requestMeta<T>(path, init)).data;
}

function withEtag(etag?: string, headers?: HeadersInit): Headers {
  const result = new Headers(headers);
  if (etag) result.set("if-match", etag);
  return result;
}

export const api = {
  get: <T>(path: string, init: RequestInit = {}) => request<T>(path, init),
  getMeta: <T>(path: string, init: RequestInit = {}) => requestMeta<T>(path, init),
  post: <T>(path: string, body?: unknown, etag?: string) =>
    request<T>(path, {
      method: "POST",
      headers: withEtag(etag),
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  postMeta: <T>(path: string, body?: unknown, etag?: string) =>
    requestMeta<T>(path, {
      method: "POST",
      headers: withEtag(etag),
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  postIdempotent: <T>(path: string, body: unknown, key: string, etag?: string) =>
    request<T>(path, {
      method: "POST",
      headers: withEtag(etag, { "idempotency-key": key }),
      body: JSON.stringify(body),
    }),
  postIdempotentMeta: <T>(path: string, body: unknown, key: string, etag?: string) =>
    requestMeta<T>(path, {
      method: "POST",
      headers: withEtag(etag, { "idempotency-key": key }),
      body: JSON.stringify(body),
    }),
  patch: <T>(path: string, body: unknown, etag?: string) =>
    request<T>(path, { method: "PATCH", headers: withEtag(etag), body: JSON.stringify(body) }),
  patchMeta: <T>(path: string, body: unknown, etag?: string) =>
    requestMeta<T>(path, { method: "PATCH", headers: withEtag(etag), body: JSON.stringify(body) }),
  put: <T>(path: string, body: unknown, etag?: string) =>
    request<T>(path, { method: "PUT", headers: withEtag(etag), body: JSON.stringify(body) }),
  putMeta: <T>(path: string, body: unknown, etag?: string) =>
    requestMeta<T>(path, { method: "PUT", headers: withEtag(etag), body: JSON.stringify(body) }),
  delete: <T = void>(path: string, etag?: string) =>
    request<T>(path, { method: "DELETE", headers: withEtag(etag) }),
  deleteMeta: <T = void>(path: string, etag?: string) =>
    requestMeta<T>(path, { method: "DELETE", headers: withEtag(etag) }),
  upload: <T>(file: File) =>
    request<T>("/files", {
      method: "POST",
      headers: { "content-type": file.type || "application/octet-stream", "x-file-name": encodeURIComponent(file.name) },
      body: file,
    }),
  uploadToMeta: <T>(path: string, file: File, etag?: string) =>
    requestMeta<T>(path, {
      method: "POST",
      headers: withEtag(etag, {
        "content-type": file.type || "application/octet-stream",
        "x-file-name": encodeURIComponent(file.name),
      }),
      body: file,
    }),
  rawUrl: (path: string) => url(path),
};

export function messageOf(error: unknown): string {
  if (
    error instanceof AcalysApiError &&
    error.status === 409 &&
    error.code === "CONFLICT" &&
    /^Expected version \d+, current version is \d+$/.test(error.message)
  ) {
    return "This assistant changed in another tab. The latest version has been reloaded.";
  }
  return error instanceof Error ? error.message : "Something went wrong";
}

function boundedNumber(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number(raw);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function backoffMs(attempt: number): number {
  return Math.min(2_000, 200 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 150);
}

function retryAfterMs(response: Response, attempt: number): number {
  const raw = response.headers.get("retry-after");
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) return Math.min(5_000, Math.max(0, seconds * 1_000));
    const date = Date.parse(raw);
    if (Number.isFinite(date)) return Math.min(5_000, Math.max(0, date - Date.now()));
  }
  return backoffMs(attempt);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

function mergeSignals(a: AbortSignal | null | undefined, b: AbortSignal): AbortSignal {
  if (!a) return b;
  if (a.aborted) return a;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);

  const controller = new AbortController();
  const abort = () => controller.abort();
  a.addEventListener("abort", abort, { once: true });
  b.addEventListener("abort", abort, { once: true });
  return controller.signal;
}
