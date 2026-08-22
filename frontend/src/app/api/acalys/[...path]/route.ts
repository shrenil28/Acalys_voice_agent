import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const INTERNAL_BASE = (process.env.ACALYS_DASHBOARD_INTERNAL_URL ?? "http://127.0.0.1:4100").replace(/\/$/, "");
const GATEWAY_SHARED_SECRET = process.env.ACALYS_DASHBOARD_GATEWAY_SHARED_SECRET ?? "";
const CLIENT_IP_SOURCE_HEADER = (process.env.ACALYS_TRUSTED_CLIENT_IP_SOURCE_HEADER ?? "").trim().toLowerCase();
const SESSION_COOKIE_NAME = process.env.ACALYS_SESSION_COOKIE_NAME ?? (process.env.NODE_ENV === "production" ? "__Host-acalys_session" : "acalys_session");
const PUBLIC_ORIGIN = normalizeConfiguredOrigin(process.env.ACALYS_DASHBOARD_PUBLIC_ORIGIN);
const CLIENT_IP_HEADER = "x-acalys-client-ip";
const CLIENT_IP_TIMESTAMP_HEADER = "x-acalys-client-ip-timestamp";
const CLIENT_IP_SIGNATURE_HEADER = "x-acalys-client-ip-signature";
const CLIENT_IP_SIGNATURE_VERSION = "acalys-client-ip-v1";

const ALLOWED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "x-file-name",
  "if-match",
  "range",
  "x-request-id",
  "idempotency-key",
  "origin",
];

const ALLOWED_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-disposition",
  "etag",
  "location",
  "retry-after",
  "x-request-id",
  "x-next-cursor",
  "x-has-more",
  "x-total-count",
  "accept-ranges",
  "content-range",
  "set-cookie",
];

type Context = { params: Promise<{ path: string[] }> };

function normalizeConfiguredOrigin(value: string | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (!parsed.protocol.startsWith("http") || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  requestId: string,
  retryable = false,
  details: Record<string, unknown> = {},
): Response {
  const headers = new Headers({
    "cache-control": "no-store, private",
    "x-content-type-options": "nosniff",
    "x-request-id": requestId,
  });
  return Response.json({ error: { code, message, requestId, details, ...(retryable ? { retryable: true } : {}) } }, { status, headers });
}

function normalizeRequestId(value: string | null): string {
  return value && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : `next_${crypto.randomUUID()}`;
}

function trustedSourceIp(request: NextRequest): string | null {
  if (!CLIENT_IP_SOURCE_HEADER || CLIENT_IP_SOURCE_HEADER.startsWith("x-acalys-client-ip")) return null;
  const raw = request.headers.get(CLIENT_IP_SOURCE_HEADER);
  if (!raw) return null;

  // The configured ingress header must be overwritten by trusted infrastructure. For XFF,
  // the first item is the original client address after that normalization step.
  const candidate = raw.split(",", 1)[0]?.trim() ?? "";
  return isIP(candidate) === 0 ? null : candidate;
}

function signClientIp(headers: Headers, ip: string, requestId: string): void {
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", GATEWAY_SHARED_SECRET)
    .update(CLIENT_IP_SIGNATURE_VERSION, "utf8")
    .update("\0", "utf8")
    .update(timestamp, "utf8")
    .update("\0", "utf8")
    .update(requestId, "utf8")
    .update("\0", "utf8")
    .update(ip, "utf8")
    .digest("base64url");
  headers.set(CLIENT_IP_HEADER, ip);
  headers.set(CLIENT_IP_TIMESTAMP_HEADER, timestamp);
  headers.set(CLIENT_IP_SIGNATURE_HEADER, signature);
}

async function proxy(request: NextRequest, { params }: Context): Promise<Response> {
  const requestId = normalizeRequestId(request.headers.get("x-request-id"));
  const { path } = await params;
  if (!path.length || path.some((segment) => !segment || segment === "." || segment === "..")) {
    return errorResponse(404, "ROUTE_NOT_FOUND", "Dashboard route not found", requestId);
  }

  // Runtime callbacks are service-to-service endpoints and must never be exposed through
  // the browser-authenticated dashboard gateway.
  if (path[0] === "runtime") {
    return errorResponse(404, "RUNTIME_ROUTE_PRIVATE", "Runtime callback routes are not browser accessible", requestId);
  }

  if (!["GET", "HEAD"].includes(request.method)) {
    const origin = request.headers.get("origin");
    const fetchSite = request.headers.get("sec-fetch-site");
    const expectedOrigin = PUBLIC_ORIGIN ?? (process.env.NODE_ENV === "production" ? null : request.nextUrl.origin);
    if (!expectedOrigin) {
      return errorResponse(
        503,
        "GATEWAY_PUBLIC_ORIGIN_UNAVAILABLE",
        "The dashboard gateway public origin is not configured correctly",
        requestId,
        true,
      );
    }
    // Production dashboard mutations are browser-originated and must carry an exact trusted
    // Origin. We intentionally do not trust request.nextUrl.origin behind TLS termination,
    // because that reflects the internal Next hop rather than the externally authenticated origin.
    if (!origin || origin !== expectedOrigin) {
      return errorResponse(403, "CROSS_ORIGIN_MUTATION_REJECTED", "Dashboard mutations must be same-origin", requestId);
    }
    if (fetchSite && !["same-origin", "same-site", "none"].includes(fetchSite)) {
      return errorResponse(403, "CROSS_SITE_MUTATION_REJECTED", "Cross-site dashboard mutations are not allowed", requestId);
    }
  }

  const target = new URL(`${INTERNAL_BASE}/dashboard/v1/${path.map(encodeURIComponent).join("/")}`);
  target.search = request.nextUrl.search;

  const headers = new Headers();
  for (const name of ALLOWED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const sessionCookie = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (sessionCookie) headers.set("cookie", `${SESSION_COOKIE_NAME}=${sessionCookie}`);
  headers.set("x-request-id", requestId);

  const clientIp = trustedSourceIp(request);
  if (process.env.NODE_ENV === "production" && (!GATEWAY_SHARED_SECRET || !CLIENT_IP_SOURCE_HEADER || !clientIp)) {
    return errorResponse(
      503,
      "GATEWAY_CLIENT_ADDRESS_UNAVAILABLE",
      "The dashboard gateway client-address trust boundary is not configured correctly",
      requestId,
      true,
    );
  }
  if (GATEWAY_SHARED_SECRET && clientIp) signClientIp(headers, clientIp, requestId);

  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    redirect: "manual",
    cache: "no-store",
    signal: request.signal,
  };

  if (!["GET", "HEAD"].includes(request.method)) {
    init.body = request.body;
    init.duplex = "half";
  }

  let upstream: Response;
  try {
    upstream = await fetch(target, init);
  } catch {
    return errorResponse(503, "BACKEND_UNAVAILABLE", "The Acalys backend is unavailable", requestId, true);
  }

  const out = new Headers();
  for (const name of ALLOWED_RESPONSE_HEADERS) {
    if (name === "set-cookie") continue;
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  const getSetCookie = (upstream.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies = getSetCookie ? getSetCookie.call(upstream.headers) : [];
  if (setCookies.length > 0) {
    for (const value of setCookies) out.append("set-cookie", value);
  } else {
    const fallbackSetCookie = upstream.headers.get("set-cookie");
    if (fallbackSetCookie) out.append("set-cookie", fallbackSetCookie);
  }
  out.set("cache-control", "no-store, private");
  out.set("x-content-type-options", "nosniff");

  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export const GET = proxy;
export const POST = proxy;
export const PATCH = proxy;
export const PUT = proxy;
export const DELETE = proxy;
export const HEAD = proxy;
