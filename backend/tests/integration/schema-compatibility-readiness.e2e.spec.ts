import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { SchemaCompatibilityService } from "../../src/common/db/schema-compatibility.service.js";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";

/**
 * Release Gate R2 — readiness means "this process can serve correctly", not "its dependencies
 * answered".
 *
 * R1 found the difference in production shape: a process against a database one migration behind
 * returned `readyz` 200, because PostgreSQL and Redis were both reachable, and then failed the
 * first write touching a new column. An orchestrator would have seen a healthy pod and sent it
 * traffic.
 *
 * Liveness and readiness stay separate throughout. A process refusing work because its schema is
 * behind is alive and correctly not ready; failing liveness there would restart it in a loop that
 * fixes nothing.
 */

describe.sequential("schema compatibility readiness", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let schema: SchemaCompatibilityService;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    schema = app.get(SchemaCompatibilityService);
  }, 180_000);

  afterAll(async () => { await app?.close(); });

  function inject(options: Parameters<NestFastifyApplication["inject"]>[0]) {
    return app.getHttpAdapter().getInstance().inject(options as any);
  }

  /** Restore the migration ledger, so one test's damage cannot leak into the next. */
  async function withLedger<T>(mutate: () => Promise<void>, assertions: () => Promise<T>): Promise<T> {
    const rows = await db.db.execute(
      sql`SELECT filename, checksum_sha256 FROM schema_migrations ORDER BY filename`,
    ) as unknown as Array<{ filename: string; checksum_sha256: string | null }>;
    try {
      await mutate();
      return await assertions();
    } finally {
      await db.db.execute(sql`DELETE FROM schema_migrations`);
      for (const row of rows) {
        await db.db.execute(sql`
          INSERT INTO schema_migrations (filename, checksum_sha256)
          VALUES (${row.filename}, ${row.checksum_sha256})
        `);
      }
    }
  }

  it("reports compatible against a fully migrated database", async () => {
    const result = await schema.check();
    expect(result.state).toBe("compatible");
    // Non-vacuity: a build that shipped no migrations would also report "compatible".
    expect(result.expected).toBeGreaterThan(50);
    expect(schema.expectedHead()).toMatch(/^\d{4}_.*\.sql$/);
  });

  it("is ready while the schema matches", async () => {
    const response = await inject({ method: "GET", url: "/readyz" });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).checks.schema).toBe("compatible");
  });

  it("refuses readiness when the database is behind", async () => {
    // THE case R1 found. Every dependency is reachable and the process is still not fit to serve.
    await withLedger(
      async () => {
        await db.db.execute(sql`
          DELETE FROM schema_migrations
          WHERE filename = (SELECT max(filename) FROM schema_migrations)
        `);
      },
      async () => {
        const result = await schema.check();
        expect(result.state).toBe("behind");
        expect((result as unknown as { missing: string[] }).missing).toHaveLength(1);

        const response = await inject({ method: "GET", url: "/readyz" });
        expect(response.statusCode).toBe(503);
        // Asserted on the serialized body rather than a fixed nesting, because the refusal
        // travels through the app's error envelope and the shape is not this test's subject.
        // Postgres reachable AND schema behind is the whole point: a dependency check passes.
        expect(response.body).toContain("behind");
        expect(response.body).toContain("postgres");
      },
    );
  });

  it("stays alive while refusing readiness", async () => {
    // Liveness must not fail here: restarting a process whose database is behind fixes nothing
    // and turns a recoverable state into a crash loop.
    await withLedger(
      async () => {
        await db.db.execute(sql`
          DELETE FROM schema_migrations
          WHERE filename = (SELECT max(filename) FROM schema_migrations)
        `);
      },
      async () => {
        expect((await inject({ method: "GET", url: "/readyz" })).statusCode).toBe(503);
        expect((await inject({ method: "GET", url: "/livez" })).statusCode).toBe(200);
      },
    );
  });

  it("refuses readiness when the database is ahead of this build", async () => {
    // A rolling deploy where an old process meets an already-migrated database. This is where a
    // write can hit a constraint the running code has never heard of, so it fails closed too.
    await withLedger(
      async () => {
        await db.db.execute(sql`
          INSERT INTO schema_migrations (filename, checksum_sha256)
          VALUES (${"9999_from_a_newer_release.sql"}, ${"0".repeat(64)})
        `);
      },
      async () => {
        const result = await schema.check();
        expect(result.state).toBe("ahead");
        expect((result as unknown as { unknown: string[] }).unknown).toEqual(["9999_from_a_newer_release.sql"]);
        expect((await inject({ method: "GET", url: "/readyz" })).statusCode).toBe(503);
      },
    );
  });

  it("refuses readiness when the migration ledger cannot be read at all", async () => {
    // An entirely unmigrated database is the most extreme form of behind, and is reported rather
    // than guessed at.
    await withLedger(
      async () => { await db.db.execute(sql`ALTER TABLE schema_migrations RENAME TO schema_migrations_hidden`); },
      async () => {
        const result = await schema.check();
        expect(result.state).toBe("unreadable");
        expect((await inject({ method: "GET", url: "/readyz" })).statusCode).toBe(503);
        await db.db.execute(sql`ALTER TABLE schema_migrations_hidden RENAME TO schema_migrations`);
      },
    );
  });

  it("never puts connection details or data in the refusal body", async () => {
    // The probe is unauthenticated, so its body is a disclosure surface. Counts, states and
    // migration filenames only.
    await withLedger(
      async () => {
        await db.db.execute(sql`
          DELETE FROM schema_migrations
          WHERE filename = (SELECT max(filename) FROM schema_migrations)
        `);
      },
      async () => {
        const body = (await inject({ method: "GET", url: "/readyz" })).body;
        const parsed = JSON.parse(body) as { schema?: { missing?: unknown } };
        const missing = Array.isArray(parsed.schema?.missing) ? (parsed.schema.missing as string[]) : [];

        // Migration filenames are disclosed on purpose (see above), and a legitimate one may contain a word
        // this scan looks for -- `0096_email_verification_tokens.sql` contains "token". They are therefore
        // checked by SHAPE, so the field cannot become a leak vector, and the substring scan runs across
        // everything else in the body at full strength.
        for (const filename of missing) {
          expect(filename, "the missing list may carry migration filenames and nothing else").toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
        }
        const withoutFilenames = missing.reduce((text, filename) => text.split(filename).join(""), body);
        for (const marker of ["postgres://", "password", "secret", "token", "@"]) {
          expect(withoutFilenames.toLowerCase()).not.toContain(marker.toLowerCase());
        }
      },
    );
  });
});
