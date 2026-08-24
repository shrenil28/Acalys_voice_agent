import { sql } from "drizzle-orm";

export function coerceDatabaseDate(value: unknown): Date {
  const date = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(date.getTime())) throw new Error("PostgreSQL returned invalid authority time.");
  return date;
}

/**
 * Read PostgreSQL's wall clock at the point where the transaction owns the
 * relevant row locks. Security-sensitive expiry/lease decisions should use
 * this rather than an application-host clock that may be skewed.
 */
export async function databaseAuthorityNow(tx: any): Promise<Date> {
  const rows = await tx.execute(sql`SELECT clock_timestamp() AS authority_now`);
  const row = (rows.rows?.[0] ?? rows[0]) as { authority_now?: Date | string } | undefined;
  if (!row?.authority_now) throw new Error("PostgreSQL did not return authority time.");
  return coerceDatabaseDate(row.authority_now);
}
