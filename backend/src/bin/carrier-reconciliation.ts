import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { EncryptionService } from "../common/crypto/encryption.service.js";
import { Database } from "../common/db/database.js";
import { env } from "../config/env.js";
import { TelephonyCarrierCredentialResolver } from "../modules/telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { CarrierReconciliationService } from "../modules/telephony/carrier-reconciliation.service.js";

/**
 * Carrier usage and invoice reconciliation (T4), for an operator. Read-only: it writes nothing.
 *
 *   --from YYYY-MM-DD   first UTC day, inclusive
 *   --to   YYYY-MM-DD   UTC day after the last, exclusive
 *   --org  <orgId>      one organization (default: all)
 *   --invoice           also read each carrier account's own usage totals for those days
 *
 * Prints one JSON report: per-Call comparison of the carrier's record with Acalys' measurement
 * (counts, and sample Call ids for anything that needs a look), carrier cost per organization and
 * currency, and with --invoice the carrier's usage totals beside the per-call facts' sum.
 * It never prints a phone number, a name or a credential.
 */

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value.`);
  return value;
}

function day(args: readonly string[], name: string): Date {
  const raw = option(args, name);
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(`${raw}T00:00:00Z`))) {
    throw new Error(`${name} must be a UTC day, YYYY-MM-DD.`);
  }
  return new Date(`${raw}T00:00:00Z`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const from = day(args, "--from");
  const to = day(args, "--to");
  if (to.getTime() - from.getTime() > 93 * 86_400_000) throw new Error("A window is at most 93 days.");
  const orgId = option(args, "--org");
  const client = postgres(env().DATABASE_URL, { max: 2, prepare: false });
  try {
    const database = { db: drizzle(client) } as unknown as Database;
    const service = new CarrierReconciliationService(
      database,
      new TelephonyCarrierCredentialResolver(database, new EncryptionService()),
    );
    const report = await service.reconcile({ from, to, ...(orgId ? { orgId } : {}), invoice: args.includes("--invoice") });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    await client.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  // The message only: an error object from a driver can carry a connection string.
  process.stderr.write(`carrier reconciliation failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
