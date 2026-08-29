import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { env } from "../config/env.js";

const MIGRATION_FILE = /^(\d{4})_[a-z0-9][a-z0-9_-]*\.sql$/;
const TX_CONTROL = /^\s*(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK)\b/im;
const LOCK_NAME = "acalys:schema-migrations";

export function migrationChecksum(contents: string): string {
  return createHash("sha256").update(contents, "utf8").digest("hex");
}

/**
 * Removes SQL constructs whose contents are not executable top-level statements while
 * preserving line breaks. PostgreSQL PL/pgSQL function bodies contain BEGIN/COMMIT-like
 * tokens inside dollar-quoted strings; a plain multiline regex would reject every such
 * migration even though the migration itself does not own the transaction.
 */
export function stripNonTopLevelSql(source: string): string {
  const output = source.split("");
  let index = 0;
  let blockCommentDepth = 0;

  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i += 1) {
      if (output[i] !== "\n" && output[i] !== "\r") output[i] = " ";
    }
  };

  while (index < source.length) {
    if (blockCommentDepth > 0) {
      if (source.startsWith("/*", index)) {
        blockCommentDepth += 1;
        blank(index, index + 2);
        index += 2;
        continue;
      }
      if (source.startsWith("*/", index)) {
        blockCommentDepth -= 1;
        blank(index, index + 2);
        index += 2;
        continue;
      }
      blank(index, index + 1);
      index += 1;
      continue;
    }

    if (source.startsWith("--", index)) {
      const end = source.indexOf("\n", index + 2);
      const stop = end === -1 ? source.length : end;
      blank(index, stop);
      index = stop;
      continue;
    }

    if (source.startsWith("/*", index)) {
      blockCommentDepth = 1;
      blank(index, index + 2);
      index += 2;
      continue;
    }

    const quote = source[index];
    if (quote === "'") {
      const start = index;
      index += 1;
      while (index < source.length) {
        if (source[index] === "\\") {
          index += Math.min(2, source.length - index);
          continue;
        }
        if (source[index] === "'") {
          if (source[index + 1] === "'") {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      blank(start, index);
      continue;
    }

    if (quote === '"') {
      const start = index;
      index += 1;
      while (index < source.length) {
        if (source[index] === '"') {
          if (source[index + 1] === '"') {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      blank(start, index);
      continue;
    }

    if (quote === "$") {
      const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(source.slice(index));
      if (match) {
        const delimiter = match[0];
        const start = index;
        const bodyStart = index + delimiter.length;
        const close = source.indexOf(delimiter, bodyStart);
        index = close === -1 ? source.length : close + delimiter.length;
        blank(start, index);
        continue;
      }
    }

    index += 1;
  }

  return output.join("");
}

export function validateMigrationSource(filename: string, contents: string): void {
  if (!MIGRATION_FILE.test(filename)) {
    throw new Error(`Invalid migration filename: ${filename}. Expected NNNN_description.sql.`);
  }
  if (TX_CONTROL.test(stripNonTopLevelSql(contents))) {
    throw new Error(`${filename} contains top-level transaction-control SQL. The migration runner owns BEGIN/COMMIT.`);
  }
}

/** Refuse parallel branches that reuse one sequence number under different filenames. */
export function validateMigrationSequence(files: readonly string[]): void {
  const bySequence = new Map<string, string>();
  for (const filename of files) {
    const sequence = MIGRATION_FILE.exec(filename)?.[1];
    if (!sequence) continue;
    const prior = bySequence.get(sequence);
    if (prior) throw new Error(`Migration sequence ${sequence} is claimed by both ${prior} and ${filename}.`);
    bySequence.set(sequence, filename);
  }
}

export async function runMigrations(databaseUrl = env().DATABASE_URL): Promise<void> {
  const client = postgres(databaseUrl, {
    max: 1,
    prepare: false,
    connect_timeout: 10,
    idle_timeout: 10,
  });
  const migrationDir = fileURLToPath(new URL("../../migrations/", import.meta.url));
  let locked = false;

  try {
    await client`select pg_advisory_lock(hashtextextended(${LOCK_NAME}, 0))`;
    locked = true;

    await client.unsafe(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        checksum_sha256 text,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // Compatibility with an early local database created by the pre-checksum runner.
    await client.unsafe(`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum_sha256 text`);

    const files = (await readdir(migrationDir))
      .filter((file) => file.endsWith(".sql"))
      .sort((left, right) => left.localeCompare(right));

    if (files.length === 0) throw new Error(`No SQL migrations found in ${migrationDir}`);
    validateMigrationSequence(files);

    const contentsByFile = new Map<string, { contents: string; checksum: string }>();
    for (const filename of files) {
      const contents = await readFile(join(migrationDir, filename), "utf8");
      validateMigrationSource(filename, contents);
      contentsByFile.set(filename, { contents, checksum: migrationChecksum(contents) });
    }

    const appliedRows = await client<{ filename: string; checksum_sha256: string | null }[]>`
      SELECT filename, checksum_sha256
      FROM schema_migrations
      ORDER BY filename
    `;
    const knownFiles = new Set(files);
    const removed = appliedRows.filter((row) => !knownFiles.has(row.filename));
    if (removed.length > 0) {
      throw new Error(`Database contains migration(s) missing from this release: ${removed.map((row) => row.filename).join(", ")}`);
    }

    const applied = new Map(appliedRows.map((row) => [row.filename, row.checksum_sha256]));
    for (const filename of files) {
      const migration = contentsByFile.get(filename)!;
      const storedChecksum = applied.get(filename);
      if (storedChecksum !== undefined) {
        if (storedChecksum === null) {
          // This only supports databases created by the earliest Phase-1 development runner.
          // Once backfilled, future edits to an applied migration fail hard.
          await client`
            UPDATE schema_migrations
            SET checksum_sha256 = ${migration.checksum}
            WHERE filename = ${filename} AND checksum_sha256 IS NULL
          `;
          continue;
        }
        if (storedChecksum !== migration.checksum) {
          throw new Error(`Applied migration ${filename} was modified after deployment (checksum mismatch).`);
        }
        continue;
      }

      console.log(`Applying ${filename}`);
      await client.begin(async (tx) => {
        await tx`SET LOCAL lock_timeout = '10s'`;
        await tx`SET LOCAL statement_timeout = '2min'`;
        await tx.unsafe(migration.contents);
        await tx`
          INSERT INTO schema_migrations (filename, checksum_sha256)
          VALUES (${filename}, ${migration.checksum})
        `;
      });
    }

    console.log(`Migrations complete (${files.length} known).`);
  } finally {
    if (locked) {
      try {
        await client`select pg_advisory_unlock(hashtextextended(${LOCK_NAME}, 0))`;
      } catch {
        // Connection teardown is still attempted if the explicit unlock cannot be sent.
      }
    }
    await client.end({ timeout: 5 });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await runMigrations();
}
