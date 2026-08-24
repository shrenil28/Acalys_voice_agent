const ALLOWED_SCHEMES = new Set(["http:", "https:"]);

/**
 * Normalize a configured browser Origin to the exact serialization emitted by
 * user agents. An Origin is a scheme/host/port tuple: credentials, paths,
 * queries and fragments are not part of the security principal and are rejected
 * rather than silently discarded.
 */
export function normalizeAllowedOrigin(value: string): string | null {
  const raw = value.trim();
  if (raw === "*") return "*";

  try {
    const url = new URL(raw);
    if (!ALLOWED_SCHEMES.has(url.protocol)) return null;
    if (!url.hostname || url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== "/") return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function normalizeAllowedOrigins(values: readonly string[]): string[] {
  const normalized = values.map((value) => normalizeAllowedOrigin(value));
  if (normalized.some((value) => value === null)) {
    throw new Error("allowedOrigins contains an invalid browser origin");
  }
  return [...new Set(normalized as string[])];
}
