import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { EncryptionService } from "../common/crypto/encryption.service.js";
import { Database } from "../common/db/database.js";
import { env } from "../config/env.js";
import {
  TelephonyProviderAccountMigrationService,
  type LegacyCredentialPreflight,
} from "../modules/telephony-provider-accounts/telephony-provider-account-migration.service.js";

/**
 * The operator entry point for moving per-number carrier credentials onto provider accounts.
 *
 * `preflight` and `verify` only count. `migrate` changes one number per transaction and is safe
 * to interrupt and re-run. Nothing here removes the legacy read path: that is a code change,
 * made only after `verify` passes in every environment.
 *
 * See docs/RUNBOOK_TELEPHONY_PROVIDER_ACCOUNT_MIGRATION.md for the procedure this serves.
 */

function connect(): { database: Database; close: () => Promise<void> } {
  const client = postgres(env().DATABASE_URL, { max: 4, prepare: false });
  const database = { db: drizzle(client) } as unknown as Database;
  return { database, close: async () => { await client.end({ timeout: 5 }); } };
}

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value.`);
  return value;
}

function renderPreflight(report: LegacyCredentialPreflight): string {
  return [
    `migratable (active, legacy envelope): ${report.migratable}`,
    `awaiting teardown (legacy envelope):  ${report.awaitingTeardown}`,
    `unsupported provider (inert):         ${report.unsupportedProvider}`,
    `linked to an account:                 ${report.linked}`,
  ].join("\n");
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const orgId = option(rest, "--org");
  const { database, close } = connect();
  const migration = new TelephonyProviderAccountMigrationService(database, new EncryptionService());
  try {
    if (command === "preflight") {
      // Counts only. Safe to paste into a ticket.
      process.stdout.write(`${renderPreflight(await migration.preflight(orgId))}\n`);
      return;
    }

    if (command === "migrate") {
      const batch = option(rest, "--batch");
      const batchSize = batch === undefined ? 100 : Number(batch);
      if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
        throw new Error("--batch must be an integer from 1 to 1000.");
      }
      const summary = await migration.migrateAll({ orgId, batchSize });
      process.stdout.write([
        `scanned=${summary.scanned} migrated=${summary.migrated}`,
        `accountsCreated=${summary.accountsCreated} accountsReused=${summary.accountsReused}`,
        `skipped: noLongerEligible=${summary.skipped.no_longer_eligible}`
          + ` unreadable=${summary.skipped.credentials_unreadable}`
          + ` incompatible=${summary.skipped.credentials_incompatible}`,
      ].join("\n") + "\n");
      const blocked = summary.skipped.credentials_unreadable + summary.skipped.credentials_incompatible;
      if (blocked > 0) {
        // Those numbers keep working on their envelope, but they will hold `verify` open until
        // someone re-registers them. Called out rather than buried in a count.
        process.stdout.write(`\n${blocked} numbers could not be migrated and still use legacy credentials.\n`);
        process.exitCode = 2;
      }
      return;
    }

    if (command === "verify") {
      const report = await migration.preflight(orgId);
      process.stdout.write(`${renderPreflight(report)}\n\n`);
      if (report.migratable > 0 || report.awaitingTeardown > 0) {
        throw new Error("Legacy per-number carrier credentials are still in use; the legacy read path must stay.");
      }
      process.stdout.write("No carrier path reads a legacy per-number envelope in this scope.\n");
      return;
    }

    throw new Error(
      "Usage: migrate-telephony-provider-accounts <preflight | migrate [--batch n] | verify> [--org orgId]",
    );
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const fromDatabase = cause !== undefined || (error instanceof Error && error.name === "PostgresError");
  if (!fromDatabase) {
    // Usage and configuration errors: their messages are ours and name no secret.
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  } else {
    // Name and SQLSTATE only. A database error message here quotes the failed statement and its
    // parameters, which for an adoption include freshly sealed carrier ciphertext.
    const code = typeof cause?.code === "string" ? cause.code
      : typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "";
    process.stderr.write(`Database operation failed${code ? ` (SQLSTATE ${code})` : ""}.\n`);
  }
  process.exitCode = 1;
});
