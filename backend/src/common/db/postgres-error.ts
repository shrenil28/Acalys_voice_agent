export type PostgresErrorMetadata = {
  code?: string;
  constraint?: string;
};

/**
 * Extract structured PostgreSQL metadata without ever parsing driver error strings.
 * postgres-js may wrap the server error under `cause`; other framework layers may
 * introduce one more wrapper. Walking a bounded cause chain keeps classification
 * stable without accepting arbitrary message text as authority.
 */
export function postgresErrorMetadata(error: unknown): PostgresErrorMetadata | null {
  let current: unknown = error;
  const seen = new Set<object>();
  let firstSqlState: string | undefined;

  for (let depth = 0; depth < 6; depth += 1) {
    if (typeof current !== "object" || current === null) break;
    if (seen.has(current)) break;
    seen.add(current);

    const candidate = current as Record<string, unknown>;
    const code = typeof candidate.code === "string" && /^[0-9A-Z]{5}$/.test(candidate.code)
      ? candidate.code
      : undefined;
    const constraint = typeof candidate.constraint_name === "string"
      ? candidate.constraint_name
      : typeof candidate.constraint === "string"
        ? candidate.constraint
        : undefined;

    // Framework/node wrappers also expose a `code` field (for example ERR_* or
    // ECONNRESET). Only a five-character PostgreSQL SQLSTATE is authoritative.
    // Some wrappers mirror SQLSTATE but leave constraint metadata only on `cause`;
    // keep walking only to enrich the same SQLSTATE rather than parsing text.
    if (code) {
      firstSqlState ??= code;
      if (constraint && code === firstSqlState) return { code, constraint };
    }
    current = candidate.cause;
  }

  return firstSqlState ? { code: firstSqlState } : null;
}

export function isPostgresCode(error: unknown, code: string): boolean {
  return postgresErrorMetadata(error)?.code === code;
}

export function isPostgresConstraint(
  error: unknown,
  code: string,
  constraints: string | readonly string[],
): boolean {
  const metadata = postgresErrorMetadata(error);
  if (!metadata || metadata.code !== code || !metadata.constraint) return false;
  const allowed = typeof constraints === "string" ? [constraints] : constraints;
  return allowed.includes(metadata.constraint);
}
