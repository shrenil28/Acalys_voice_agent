/**
 * Request URLs as they may be logged (SMS phase 4B).
 *
 * Some carrier callback URLs carry a capability in their last path segment -- a random
 * per-message token for a provider that signs nothing (Exotel's SMS StatusCallback). Anyone
 * reading a log line with that URL could post to it, so the segment is replaced before any URL
 * reaches a log. The query string is dropped for the same reason.
 */
const CAPABILITY_ROUTES = [/^(\/carrier\/exotel\/sms-status\/[^/]+\/[^/]+\/)[^/?#]+/];

export function loggableUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const path = url.split("?")[0]!;
  for (const route of CAPABILITY_ROUTES) {
    if (route.test(path)) return path.replace(route, "$1[REDACTED]");
  }
  return path;
}

/** Fastify's default request serializer, with the URL made loggable. */
export function serializeRequestForLog(request: {
  method?: string; url?: string; hostname?: string; ip?: string; socket?: { remotePort?: number } | null;
}) {
  return {
    method: request.method,
    url: loggableUrl(request.url),
    hostname: request.hostname,
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort,
  };
}
