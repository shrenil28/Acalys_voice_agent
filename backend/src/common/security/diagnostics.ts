const DEFAULT_LIMIT = 1000;

const SECRET_KEY = "authorization|proxy-authorization|x-api-key|api-key|apikey|access_token|refresh_token|token|secret|client_secret|password|credential|cookie|signature";

/**
 * Keep operational diagnostics useful while stripping common credential forms.
 * This is intentionally conservative: security-sensitive failure paths should
 * prefer a stable code over raw third-party text whenever possible.
 */
export function sanitizeDiagnosticMessage(
  input: unknown,
  options: { fallback?: string; limit?: number } = {},
): string {
  const fallback = options.fallback ?? "operation failed";
  const requestedLimit = options.limit ?? DEFAULT_LIMIT;
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.floor(requestedLimit)) : DEFAULT_LIMIT;
  const raw = input instanceof Error ? input.message : String(input ?? fallback);

  const cleaned = raw
    .replace(/[\r\n\0]+/g, " ")
    // Authorization payloads may contain a scheme + credential separated by whitespace.
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\-/=]+/gi, "$1 [REDACTED]")
    // JSON diagnostics are common when an SDK stringifies an upstream error body.
    .replace(new RegExp(`("(?:${SECRET_KEY})"\\s*:\\s*)"[^"]*"`, "gi"), '$1"[REDACTED]"')
    // Header/key=value style diagnostics. Redact the whole value segment, including spaces.
    .replace(new RegExp(`\\b(${SECRET_KEY})\\s*[:=]\\s*([^,;]+)`, "gi"), "$1=[REDACTED]")
    // Strip URL userinfo and every query string, not only query keys we happen to recognize.
    .replace(/:\/\/([^/@\s:]+):([^/@\s]+)@/g, "://[REDACTED]@")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, "$1?[REDACTED]")
    .trim();

  return (cleaned || fallback).slice(0, limit);
}
