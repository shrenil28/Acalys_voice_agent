import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { Database } from "../common/db/database.js";
import { EncryptionRotationService } from "../common/crypto/encryption-rotation.service.js";
import { env } from "../config/env.js";

/**
 * The operator entry point for master-key rotation.
 *
 * Deliberately three verbs and no fourth. `preflight` and `verify` only read; `backfill` only
 * moves rows between key versions it was explicitly given. Nothing here adds a key, cuts the
 * active write version, or removes a key -- those are deployment actions on configuration, and
 * a command that could do them would make it possible to retire a key and destroy the data it
 * protected in a single mistake.
 *
 * See docs/RUNBOOK_ENCRYPTION_KEY_ROTATION.md for the procedure this serves.
 */

function connect(): { database: Database; close: () => Promise<void> } {
  const url = env().DATABASE_URL;
  const client = postgres(url, { max: 4, prepare: false });
  // The service only needs `.db`; building the real provider would drag in the Nest container
  // for a command that must run without an application.
  const database = { db: drizzle(client) } as unknown as Database;
  return { database, close: async () => { await client.end({ timeout: 5 }); } };
}

function renderPreflight(report: Awaited<ReturnType<EncryptionRotationService["preflight"]>>): string {
  const lines = [
    "Encryption rotation preflight",
    "",
    `active write version: ${report.activeWriteVersion}`,
    `loaded key versions:  ${report.loadedVersions.join(", ")}`,
    "",
  ];
  for (const domain of report.domains) {
    lines.push(domain.domain);
    const versions = Object.keys(domain.byVersion).map(Number).sort((a, b) => a - b);
    if (versions.length === 0) lines.push("  (no encrypted rows)");
    for (const version of versions) lines.push(`  v${version}: ${domain.byVersion[version]}`);
    if (domain.missingKeyVersion > 0) lines.push(`  MISSING key version: ${domain.missingKeyVersion}`);
    lines.push("");
  }
  lines.push(`unknown versions:        ${report.unknownVersions.length ? report.unknownVersions.join(", ") : "0"}`);
  lines.push(`rows missing keyVersion: ${report.totalMissingKeyVersion}`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const { database, close } = connect();
  const rotation = new EncryptionRotationService(database);
  try {
    if (command === "preflight") {
      // Counts only. Safe to paste into a ticket.
      process.stdout.write(`${renderPreflight(await rotation.preflight())}\n`);
      return;
    }

    if (command === "backfill") {
      const source = Number(rest[0]);
      const batchSize = rest[1] ? Number(rest[1]) : 100;
      if (!Number.isInteger(source) || source < 1) {
        throw new Error("Usage: backfill <sourceKeyVersion> [batchSize]");
      }
      const outcomes = await rotation.reencryptAll(source, batchSize);
      for (const outcome of outcomes) {
        process.stdout.write(
          `${outcome.domain}: reencrypted=${outcome.reencrypted} `
          + `skippedConcurrent=${outcome.skippedConcurrent} scanned=${outcome.scanned}\n`,
        );
      }
      // A skip is a tenant edit winning a race, not a failure -- but a run that skipped a lot
      // should be repeated until it stabilises, so it is called out rather than buried.
      const skipped = outcomes.reduce((total, outcome) => total + outcome.skippedConcurrent, 0);
      if (skipped > 0) process.stdout.write(`\n${skipped} rows were changed concurrently; re-run to converge.\n`);
      return;
    }

    if (command === "verify") {
      const version = Number(rest[0]);
      if (!Number.isInteger(version) || version < 1) throw new Error("Usage: verify <keyVersionToRetire>");
      await rotation.assertRetirable(version);
      process.stdout.write(`Key version ${version} holds no rows and is not the active write version.\n`);
      process.stdout.write("This is a necessary condition for retirement, not a sufficient one.\n");
      process.stdout.write("Complete the Phase D checks in the runbook before removing it.\n");
      return;
    }

    throw new Error("Usage: rotate-encryption-key <preflight | backfill <sourceVersion> [batchSize] | verify <version>>");
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  // Message only. A stack from this command can carry query text, and query text here is one
  // edit away from carrying ciphertext.
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
