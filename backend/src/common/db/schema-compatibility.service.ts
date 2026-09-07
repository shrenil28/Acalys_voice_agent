import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { Database } from "./database.js";

export type SchemaCompatibility =
  | { readonly state: "compatible"; readonly expected: number; readonly applied: number }
  | { readonly state: "behind"; readonly expected: number; readonly applied: number; readonly missing: readonly string[] }
  | { readonly state: "ahead"; readonly expected: number; readonly applied: number; readonly unknown: readonly string[] }
  | { readonly state: "unreadable"; readonly expected: number; readonly reason: string };

/**
 * Whether the database this process is talking to matches the schema this build expects.
 *
 * The gap this closes was found by Release Gate R1. The application does not migrate itself, so a
 * process can start against a database one migration behind, report `readyz` 200 because
 * PostgreSQL and Redis are both reachable, and then fail the first write that touches a new
 * column. An orchestrator sees a healthy pod and sends it traffic.
 *
 * Readiness therefore has to mean "this process can serve correctly", not "its dependencies
 * answered". A process in that state is alive and deliberately not ready.
 *
 * `ahead` fails closed as well, and that is not symmetry for its own sake: during a rolling
 * deploy an old process meeting a migrated database is exactly the case where a write can hit a
 * constraint the running code has never heard of. Refusing traffic is recoverable; serving it is
 * not.
 */
@Injectable()
export class SchemaCompatibilityService {
  /** Read once. The set of migrations a build ships with cannot change while it runs. */
  private readonly expected: readonly string[] = readdirSync(
    fileURLToPath(new URL("../../../migrations/", import.meta.url)),
  ).filter((file) => file.endsWith(".sql")).sort();

  constructor(private readonly database: Database) {}

  expectedHead(): string | undefined {
    return this.expected[this.expected.length - 1];
  }

  async check(): Promise<SchemaCompatibility> {
    let applied: string[];
    try {
      const rows = await this.database.db.execute(
        sql`SELECT filename FROM schema_migrations ORDER BY filename`,
      ) as unknown as Array<{ filename: string }>;
      applied = rows.map((row) => row.filename);
    } catch (error) {
      // No `schema_migrations` at all means an unmigrated database, which is the most extreme
      // form of "behind" -- reported as unreadable rather than guessed at.
      return {
        state: "unreadable",
        expected: this.expected.length,
        reason: error instanceof Error ? error.name : "unknown",
      };
    }

    const appliedSet = new Set(applied);
    const missing = this.expected.filter((file) => !appliedSet.has(file));
    if (missing.length > 0) {
      return { state: "behind", expected: this.expected.length, applied: applied.length, missing };
    }

    const known = new Set(this.expected);
    const unknown = applied.filter((file) => !known.has(file));
    if (unknown.length > 0) {
      return { state: "ahead", expected: this.expected.length, applied: applied.length, unknown };
    }

    return { state: "compatible", expected: this.expected.length, applied: applied.length };
  }
}
