import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Migration 0056 across representative pre-existing row shapes.
 *
 * The suite always builds a database at the current head, so "before 0056" has to be recreated:
 * the migration's own objects are dropped, rows are seeded in their pre-0056 shape, and then the
 * REAL migration file is executed. Reading `migrations/0056*.sql` rather than restating its SQL
 * is the point -- a transcription would drift from the migration it claims to verify.
 */

const MIGRATION = new URL("../../migrations/0056_call_runtime_rehydration_provenance.sql", import.meta.url);

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

describe.sequential("Call rehydration eligibility across migration 0056", () => {
  let app: NestFastifyApplication;
  let sql: postgres.Sql;
  let cookie = "";
  let orgId = "";
  let assistantId = "";
  let versionId = "";
  let versionLabel = "";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    sql = postgres(url, { max: 1, prepare: false });

    const signup = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "rehydration-upgrade@example.com", password: "correct-horse-battery-staple", organizationName: "Upgrade Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;

    const assistant = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Upgrade Assistant" },
    });
    expect(assistant.statusCode).toBe(201);
    assistantId = json<any>(assistant).id;
    const published = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie, "if-match": assistant.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    versionId = json<any>(published).version.id;
    versionLabel = json<any>(published).version.label;

    // A scheduled Call is necessarily outbound: `calls_web_shape_chk` forbids a web Call from
    // carrying a schedule window at all.
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, created_at, updated_at)
      VALUES ('pn_upgrade_fixture', ${orgId}, 'twilio', '+14155559100', 'Upgrade fixture', now(), now())`;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  /** Drop everything 0056 created, returning the schema to its 0055 shape. */
  async function rewindTo0055(): Promise<void> {
    await sql.unsafe(`
      DROP TRIGGER IF EXISTS call_runtime_resolutions_rehydration_warning_trigger ON call_runtime_resolutions;
      DROP TRIGGER IF EXISTS calls_runtime_rehydration_provenance_trigger ON calls;
      DROP TRIGGER IF EXISTS calls_rehydration_population_closed_trigger ON calls;
      DROP INDEX IF EXISTS calls_legacy_rehydration_eligible_idx;
      ALTER TABLE calls DROP COLUMN IF EXISTS legacy_rehydration_eligible;
      ALTER TABLE calls DROP COLUMN IF EXISTS runtime_rehydrated_at;
    `);
  }

  async function apply0056(): Promise<void> {
    await sql.unsafe(await readFile(MIGRATION, "utf8"));
  }

  /**
   * A Call row in its pre-0056 shape.
   *
   * Two guards have to be relaxed, and both are the reason these shapes cannot arise today:
   * `calls_runtime_commit_consistency_trigger` requires an executable Call to own exactly one
   * resolution -- which is precisely what a pre-resolution-era Call does not -- and
   * `calls_identity_and_status_trigger` requires a Call to start scheduled or queued, so a
   * historical terminal row cannot be written directly. Reconstructing history means suspending
   * the invariants that history predates.
   */
  const SEED_SUSPENDED = [
    "calls_runtime_commit_consistency_trigger",
    "calls_identity_and_status_trigger",
  ] as const;

  async function withSeedGuardsSuspended(work: () => Promise<void>): Promise<void> {
    for (const trigger of SEED_SUSPENDED) {
      await sql.unsafe(`ALTER TABLE calls DISABLE TRIGGER ${trigger}`);
    }
    try {
      await work();
    } finally {
      for (const trigger of SEED_SUSPENDED) {
        await sql.unsafe(`ALTER TABLE calls ENABLE TRIGGER ${trigger}`);
      }
    }
  }

  async function seedCall(id: string, status: string, options: { resolution?: "plain" | "rehydrated" } = {}): Promise<void> {
    await withSeedGuardsSuspended(() => seedCallRows(id, status, options));
  }

  async function seedCallRows(id: string, status: string, options: { resolution?: "plain" | "rehydrated" } = {}): Promise<void> {
    await sql.begin(async (tx) => {
      const scheduled = status === "scheduled";
      await tx`
        INSERT INTO calls (id, org_id, created_by_actor_type, created_by_actor_id, type, status,
          assistant_id, target_kind, resolved_assistant_version_id, resolved_assistant_version_label,
          assistant_overrides, phone_number_id, customer, schedule_earliest_at, schedule_latest_at,
          ended_at, ended_reason, created_at, updated_at)
        VALUES (${id}, ${orgId}, 'system', 'system',
          ${scheduled ? "outboundPhoneCall" : "webCall"}, ${status}::call_status,
          ${assistantId}, 'assistant', ${versionId}, ${versionLabel}, '{}'::jsonb,
          ${scheduled ? "pn_upgrade_fixture" : null},
          ${scheduled ? sql.json({ number: "+14155559200" }) : null},
          ${scheduled ? new Date(Date.now() + 3_600_000) : null},
          ${scheduled ? new Date(Date.now() + 3_660_000) : null},
          ${status === "ended" ? new Date() : null},
          ${status === "ended" ? "customer-ended-call" : null},
          now(), now())`;
      if (status !== "ended") {
        await tx`
          INSERT INTO call_dispatch_jobs (id, org_id, call_id, state, next_eligible_at, attempt_count,
            max_attempts, provider_idempotency_key, created_at, updated_at)
          VALUES (${`calldj_${id}`}, ${orgId}, ${id}, 'pending',
            ${scheduled ? new Date(Date.now() + 3_600_000) : new Date()},
            0, 5, ${`idem_${id}`}, now(), now())`;
      }
      await tx`
        INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status,
          reason, actor_type, metadata, created_at)
        VALUES (${`calltr_${id}`}, ${orgId}, ${id}, 1, NULL, ${status}::call_status, 'fixture', 'system', '{}'::jsonb, now())`;
      if (options.resolution) {
        const warnings = options.resolution === "rehydrated"
          ? `'[{"code":"LEGACY_CALL_RUNTIME_REHYDRATED","message":"This queued Call predates durable Call runtime snapshots; its exact Assistant version was preserved and Tool versions were re-resolved during dispatcher migration recovery."}]'`
          : `'[]'`;
        await tx.unsafe(`
          INSERT INTO call_runtime_resolutions (id, org_id, call_id, assistant_id, assistant_version_id,
            assistant_version_label, selected_by, tool_versions, warnings, resolved_at, created_at)
          VALUES ('callrr_${id}', '${orgId}', '${id}', '${assistantId}', '${versionId}',
            '${versionLabel}', 'current', '[]'::jsonb, ${warnings}::jsonb, now(), now())`);
      }
    });
  }

  async function eligibility(id: string) {
    const [row] = await sql<{ legacy_rehydration_eligible: boolean; runtime_rehydrated_at: Date | null }[]>`
      SELECT legacy_rehydration_eligible, runtime_rehydrated_at FROM calls WHERE id = ${id}`;
    return row!;
  }

  it("assigns eligibility correctly across every representative pre-0056 row shape", async () => {
    await rewindTo0055();

    // The four shapes that exist in a real database at upgrade time.
    await seedCall("call_upg_modern", "queued", { resolution: "plain" });
    await seedCall("call_upg_legacy_unresolved", "queued");
    await seedCall("call_upg_scheduled", "scheduled");
    await seedCall("call_upg_already_rehydrated", "queued", { resolution: "rehydrated" });
    await seedCall("call_upg_ended_unresolved", "ended");

    await apply0056();

    // Owns a resolution: reached the durable-snapshot world, must never rehydrate.
    expect((await eligibility("call_upg_modern")).legacy_rehydration_eligible).toBe(false);

    // Genuinely pre-resolution-era and still in flight: the one population the path exists for.
    expect((await eligibility("call_upg_legacy_unresolved")).legacy_rehydration_eligible).toBe(true);

    // Scheduling predates resolutions by two migrations, so this cannot be claimed modern. It
    // stays eligible, and is harmless because status routes it to the scheduled branch.
    expect((await eligibility("call_upg_scheduled")).legacy_rehydration_eligible).toBe(true);

    // Recovered before the latch existed. Marked ineligible so it can never recover twice, and
    // its timestamp is NOT fabricated -- the warning on its resolution is the historical record.
    const already = await eligibility("call_upg_already_rehydrated");
    expect(already.legacy_rehydration_eligible).toBe(false);
    expect(already.runtime_rehydrated_at).toBeNull();
    const [preserved] = await sql<{ warnings: unknown[] }[]>`
      SELECT warnings FROM call_runtime_resolutions WHERE call_id = 'call_upg_already_rehydrated'`;
    expect(preserved!.warnings).toEqual([expect.objectContaining({ code: "LEGACY_CALL_RUNTIME_REHYDRATED" })]);

    // Terminal Calls never dispatch again, so their eligibility is unreachable and excluded --
    // which is also what keeps the backfill write set to in-flight work rather than all history.
    expect((await eligibility("call_upg_ended_unresolved")).legacy_rehydration_eligible).toBe(false);
  });

  it("closes the eligible population against every insertion route after 0056", async () => {
    // Omitted: the database supplies the ineligible default, so an older binary that does not
    // know the column exists cannot mint a new legacy-eligible Call.
    await seedCall("call_post_omitted", "queued", { resolution: "plain" });
    expect((await eligibility("call_post_omitted")).legacy_rehydration_eligible).toBe(false);

    // The unrelated lifecycle guards are suspended for these probes so each one fails on the
    // 0056 closure specifically, rather than on whichever invariant happens to fire first.
    await withSeedGuardsSuspended(async () => {
      const insert = (id: string, column: string, value: string) => sql.unsafe(`
        INSERT INTO calls (id, org_id, created_by_actor_type, created_by_actor_id, type, status,
          assistant_id, target_kind, resolved_assistant_version_id, resolved_assistant_version_label,
          assistant_overrides, ${column}, created_at, updated_at)
        VALUES ('${id}', '${orgId}', 'system', 'system', 'webCall', 'queued',
          '${assistantId}', 'assistant', '${versionId}', '${versionLabel}', '{}'::jsonb,
          ${value}, now(), now())`);

      // Explicit true: rejected outright, so the closed population cannot be reopened.
      await expect(insert("call_post_explicit", "legacy_rehydration_eligible", "true"))
        .rejects.toMatchObject({ code: "23514" });

      // Explicit NULL: refused by NOT NULL, which the nullable encoding could not have done --
      // a DEFAULT only covers omission.
      await expect(insert("call_post_null", "legacy_rehydration_eligible", "NULL"))
        .rejects.toMatchObject({ code: "23502" });

      // A Call cannot be born already rehydrated either.
      await expect(insert("call_post_born_rehydrated", "runtime_rehydrated_at", "now()"))
        .rejects.toMatchObject({ code: "23514" });
    });

    const [survivors] = await sql<{ count: string }[]>`
      SELECT count(*)::text AS count FROM calls WHERE id LIKE 'call_post_%' AND legacy_rehydration_eligible`;
    expect(survivors!.count).toBe("0");
  });

  it("is idempotent when re-applied, preserving the eligibility it already decided", async () => {
    const before = await sql<{ id: string; legacy_rehydration_eligible: boolean }[]>`
      SELECT id, legacy_rehydration_eligible FROM calls ORDER BY id`;

    // A re-run must not widen the eligible population. The backfill is keyed on resolution
    // ownership, which does not change, so re-applying decides exactly the same thing.
    await rewindTo0055();
    await apply0056();

    const after = await sql<{ id: string; legacy_rehydration_eligible: boolean }[]>`
      SELECT id, legacy_rehydration_eligible FROM calls ORDER BY id`;
    expect(after).toEqual(before);
  });
});
