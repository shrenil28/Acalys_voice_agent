import { describe, expect, it } from "vitest";
import { migrationChecksum, stripNonTopLevelSql, validateMigrationSequence, validateMigrationSource } from "../../src/bin/migrate.js";

describe("migration runner contracts", () => {
  it("rejects sequence numbers reused by parallel migrations", () => {
    expect(() => validateMigrationSequence(["0045_one.sql", "0045_two.sql"]))
      .toThrow(/sequence 0045 is claimed/);
    expect(() => validateMigrationSequence(["0045_one.sql", "0046_two.sql"]))
      .not.toThrow();
  });
  it("uses deterministic SHA-256 checksums", () => {
    expect(migrationChecksum("SELECT 1;"))
      .toBe("17db4fd369edb9244b9f91d9aeed145c3d04ad8ba6e95d06247f07a63527d11a");
    expect(migrationChecksum("SELECT 1;"))
      .not.toBe(migrationChecksum("SELECT 2;"));
  });

  it.each(["0001_foundation.sql", "0027_add_call_events.sql"])("accepts canonical filename %s", (filename) => {
    expect(() => validateMigrationSource(filename, "CREATE TABLE example(id text);" )).not.toThrow();
  });

  it.each(["1_bad.sql", "0002 Bad.sql", "0002_bad.ts", "abcd_bad.sql"])("rejects malformed filename %s", (filename) => {
    expect(() => validateMigrationSource(filename, "SELECT 1;")).toThrow(/Invalid migration filename/);
  });

  it.each([
    "BEGIN; SELECT 1;",
    "  START TRANSACTION; SELECT 1;",
    "COMMIT;",
    "-- no explicit begin\nROLLBACK;",
  ])("rejects migration-owned transaction control", (source) => {
    expect(() => validateMigrationSource("0002_bad_transaction.sql", source)).toThrow(/transaction-control SQL/);
  });

  it("does not mistake PL/pgSQL BEGIN blocks, comments, or quoted text for top-level transaction control", () => {
    const source = `
      -- BEGIN; is documentation only
      CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.note := 'ROLLBACK; is data';
        RETURN NEW;
      END $$;
      CREATE TABLE "COMMIT" (id text);
    `;
    expect(stripNonTopLevelSql(source)).not.toMatch(/^\s*BEGIN\b/im);
    expect(() => validateMigrationSource("0003_function.sql", source)).not.toThrow();
  });

  it("accepts every checked-in migration through the same validator used in production", async () => {
    const { readdir, readFile } = await import("node:fs/promises");
    const migrationDir = new URL("../../migrations/", import.meta.url);
    const files = (await readdir(migrationDir)).filter((file) => file.endsWith(".sql"));
    expect(() => validateMigrationSequence(files)).not.toThrow();
    for (const filename of files) {
      const contents = await readFile(new URL(filename, migrationDir), "utf8");
      expect(() => validateMigrationSource(filename, contents), filename).not.toThrow();
    }
  });
});
