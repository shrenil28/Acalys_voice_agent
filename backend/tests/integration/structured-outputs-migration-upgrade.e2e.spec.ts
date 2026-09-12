import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";

/**
 * The Structured Output migrations against a REAL, POPULATED database.
 *
 * Every other suite recreates the schema and meets empty tables, which is the one shape where a
 * migration cannot fail: no CHECK can be violated by rows that do not exist, and no new index
 * can collide with data that is not there. A deployment upgrade is the opposite situation, and
 * it is the situation that actually happens.
 *
 * So this builds a database at 0084 -- the head before this phase -- seeds the row shapes a live
 * deployment already holds, and then applies 0085 through 0088. The seeded data is re-checked
 * afterwards, because "the migration succeeded" and "the existing data survived intact" are
 * different claims.
 *
 * The seed deliberately includes an Assistant with a V2 version snapshot and a completed Call
 * with provider usage, because this phase adds a column to `assistants`, a new snapshot schema
 * version that must not invalidate existing ones, and a CHECK swap on
 * `provider_usage_events.resource_kind` that every existing row has to satisfy.
 *
 * SCOPE: the seed covers the tables these three migrations actually touch -- organizations,
 * users, assistants, assistant_drafts, assistant_versions, calls, call_state_transitions and
 * provider_usage_events -- and not the whole product surface. Seeding Campaigns or Files here
 * would add rows no statement in 0085-0087 reads or alters, which buys confidence that is not
 * really there. If a later migration in this area touches another table, seed it then.
 */

const MIGRATIONS = path.resolve(import.meta.dirname, "../../migrations");
const UPGRADE_DATABASE = "acalys_structured_output_upgrade";
const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "postgres://acalys:acalys@127.0.0.1:5432/acalys_test";

const PRE_PHASE_HEAD = 84;
const PHASE_HEAD = 88;

function upgradeUrl(): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${UPGRADE_DATABASE}`;
  return url.toString();
}

async function migrationNames(): Promise<string[]> {
  return (await readdir(MIGRATIONS)).filter((name) => name.endsWith(".sql")).sort();
}

describe.sequential("structured output migrations upgrade an existing deployment", () => {
  let sql: ReturnType<typeof postgres>;
  const orgId = "org_so_upgrade";

  beforeAll(async () => {
    const admin = postgres(ADMIN_URL, { max: 1, prepare: false });
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${UPGRADE_DATABASE}`);
      await admin.unsafe(`CREATE DATABASE ${UPGRADE_DATABASE}`);
    } finally {
      await admin.end({ timeout: 5 });
    }

    sql = postgres(upgradeUrl(), { max: 1, prepare: false });
    for (const name of await migrationNames()) {
      if (Number(name.slice(0, 4)) > PRE_PHASE_HEAD) break;
      await sql.unsafe(await readFile(path.join(MIGRATIONS, name), "utf8"));
    }
  }, 240_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("seeds the resources a real deployment already holds", async () => {
    await sql.unsafe(`
      BEGIN;
      SET CONSTRAINTS ALL DEFERRED;
      INSERT INTO organizations (id, name, slug) VALUES ('${orgId}', 'SO Upgrade', 'so-upgrade');
      INSERT INTO users (id, email, email_normalized, password_hash)
      VALUES ('usr_so_upgrade', 'up@example.com', 'up@example.com', 'x');
      INSERT INTO organization_memberships (org_id, user_id, role) VALUES ('${orgId}', 'usr_so_upgrade', 'owner');
      INSERT INTO assistants (id, org_id, name, transcriber, model, voice, analysis, advanced)
      VALUES ('asst_so_upgrade', '${orgId}', 'Existing assistant', '{}', '{}', '{}', '{}', '{}');
      -- A published V2 version: the snapshot schema in use before this phase. It must stay
      -- readable, because immutable snapshots are never rewritten.
      INSERT INTO assistant_versions (id, org_id, assistant_id, version_number, label, source_revision,
                                      snapshot_schema_version, snapshot, snapshot_hash, published_at)
      VALUES ('asstv_so_upgrade', '${orgId}', 'asst_so_upgrade', 1, 'v1', 1, 2,
              '{"schemaVersion":2,"name":"Existing assistant","reusableTools":[],"tools":[],"files":[]}',
              '${"b".repeat(64)}', now());
      UPDATE assistants SET published_version_id = 'asstv_so_upgrade' WHERE id = 'asst_so_upgrade';
      INSERT INTO assistant_drafts (id, org_id, assistant_id, user_id, actor_key, revision, name,
                                    transcriber, model, voice, analysis, advanced)
      VALUES ('asstd_so_upgrade', '${orgId}', 'asst_so_upgrade', 'usr_so_upgrade', 'user:usr_so_upgrade',
              1, 'Existing assistant', '{}', '{}', '{}', '{}', '{}');
      -- A Call is walked through its real lifecycle rather than inserted already-ended: the
      -- lifecycle trigger refuses a call that springs into existence finished, and a seed the
      -- platform could not have produced would prove nothing about upgrading a real one.
      -- Frozen to the V2 version, which is the shape that matters here: a historical Call whose
      -- admission decisions were taken before Structured Outputs existed at all.
      INSERT INTO calls (id, org_id, type, status, assistant_id, created_by_actor_type,
                         resolved_assistant_version_id, resolved_assistant_version_label)
      VALUES ('call_so_upgrade', '${orgId}', 'webCall', 'queued', 'asst_so_upgrade', 'user',
              'asstv_so_upgrade', 'v1');
      INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, reason, actor_type)
      VALUES ('calltr_so_upgrade_1', '${orgId}', 'call_so_upgrade', 1, NULL, 'queued', 'call.queued', 'user');
      UPDATE calls SET status = 'in-progress', started_at = now() WHERE id = 'call_so_upgrade';
      INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, reason, actor_type)
      VALUES ('calltr_so_upgrade_2', '${orgId}', 'call_so_upgrade', 2, 'queued', 'in-progress', 'call.started', 'user');
      UPDATE calls SET status = 'ended', ended_at = now(), ended_reason = 'customer-ended-call'
      WHERE id = 'call_so_upgrade';
      INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, reason, actor_type)
      VALUES ('calltr_so_upgrade_3', '${orgId}', 'call_so_upgrade', 3, 'in-progress', 'ended', 'call.ended', 'user');
      -- An existing usage row, which 0087's CHECK swap must keep accepting.
      INSERT INTO provider_usage_events (id, org_id, provider_key, unit, quantity, account_kind, resource_kind, resource_id)
      VALUES ('usage_so_upgrade', '${orgId}', 'openai', 'tokens', 1200, 'platform', 'call', 'call_so_upgrade');
      COMMIT;
    `);

    const [calls] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM calls`;
    expect(calls!.count).toBe(1);
  });

  it("applies 0085 through 0088 against that populated database", async () => {
    const phaseMigrations = (await migrationNames()).filter((name) => {
      const number = Number(name.slice(0, 4));
      return number > PRE_PHASE_HEAD && number <= PHASE_HEAD;
    });
    expect(phaseMigrations.length).toBe(PHASE_HEAD - PRE_PHASE_HEAD);

    for (const name of phaseMigrations) {
      await sql.unsafe(await readFile(path.join(MIGRATIONS, name), "utf8"));
    }

    const tables = await sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public'
        AND (table_name LIKE 'structured_output%' OR table_name LIKE 'call_structured_output%'
             OR table_name LIKE 'assistant%structured_output%')
      ORDER BY table_name
    `;
    expect(tables.map((row) => row.table_name)).toEqual([
      "assistant_draft_structured_output_bindings",
      "assistant_structured_output_bindings",
      "call_structured_output_analyses",
      "call_structured_output_pins",
      "structured_output_revisions",
      "structured_output_runs",
      "structured_outputs",
    ]);
  });

  it("leaves the existing rows exactly as they were", async () => {
    const [assistant] = await sql<{ name: string; plan: unknown }[]>`
      SELECT name, artifact_plan_structured_outputs AS plan FROM assistants WHERE id = 'asst_so_upgrade'
    `;
    expect(assistant!.name).toBe("Existing assistant");
    // The new column defaults to an empty plan: an existing Assistant extracts nothing until
    // somebody says otherwise, which is the only safe reading of silence.
    expect(assistant!.plan).toEqual([]);

    const [draft] = await sql<{ initialized: boolean }[]>`
      SELECT structured_output_bindings_initialized AS initialized FROM assistant_drafts WHERE id = 'asstd_so_upgrade'
    `;
    // An existing draft has NOT taken ownership of a selection, so it inherits the shared one
    // rather than looking like a deliberate detachment.
    expect(draft!.initialized).toBe(false);

    const [version] = await sql<{ schema_version: number; snapshot: { schemaVersion: number } }[]>`
      SELECT snapshot_schema_version AS schema_version, snapshot FROM assistant_versions WHERE id = 'asstv_so_upgrade'
    `;
    // The V2 snapshot is untouched. Rewriting it would break its integrity hash and make every
    // historical version unreadable.
    expect(version!.schema_version).toBe(2);
    expect(version!.snapshot.schemaVersion).toBe(2);

    const [org] = await sql<{ compliance_mode: string; updated: string | null }[]>`
      SELECT compliance_mode, compliance_mode_updated_at AS updated FROM organizations WHERE id = '${sql.unsafe(orgId)}'
    `;
    // Compliance mode defaults OFF: a migration must never silently stop an existing
    // organization's data being stored.
    expect(org!.compliance_mode).toBe("off");
    expect(org!.updated).toBeNull();

    const [usage] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM provider_usage_events WHERE id = 'usage_so_upgrade'
    `;
    expect(usage!.count).toBe(1);
  });

  it("accepts the new usage kind and still refuses an unknown one", async () => {
    await sql.unsafe(`
      INSERT INTO provider_usage_events (id, org_id, provider_key, unit, quantity, account_kind, resource_kind, resource_id)
      VALUES ('usage_so_new', '${orgId}', 'openai', 'tokens', 50, 'platform', 'structured_output_run', 'sorun_x:1')
    `);
    await expect(sql.unsafe(`
      INSERT INTO provider_usage_events (id, org_id, provider_key, unit, quantity, account_kind, resource_kind, resource_id)
      VALUES ('usage_so_bad', '${orgId}', 'openai', 'tokens', 50, 'platform', 'invented_kind', 'x')
    `)).rejects.toThrow(/resource_kind/);
  });

  it("keeps an existing Call able to schedule analysis after the upgrade", async () => {
    // The whole point of the upgrade: a Call that existed before this phase is a valid target
    // for the new scheduling row, with its foreign keys and org coherence intact.
    await sql.unsafe(`
      INSERT INTO call_structured_output_analyses (call_id, org_id) VALUES ('call_so_upgrade', '${orgId}')
    `);
    const [analysis] = await sql<{ state: string }[]>`
      SELECT state FROM call_structured_output_analyses WHERE call_id = 'call_so_upgrade'
    `;
    expect(analysis!.state).toBe("pending");

    // A real definition in this organization, so the next assertion fails on tenant coherence
    // rather than on a row that simply is not there -- a missing-row error would prove nothing.
    await sql.unsafe(`
      INSERT INTO structured_outputs (id, org_id, name, type, schema)
      VALUES ('so_upgrade_real', '${orgId}', 'booked', 'ai', '{"type":"boolean"}');
      INSERT INTO structured_output_revisions (id, org_id, structured_output_id, definition, definition_hash, name, type)
      VALUES ('sorev_upgrade_real', '${orgId}', 'so_upgrade_real',
              '{"name":"booked","type":"ai","schema":{"type":"boolean"}}',
              '${"a".repeat(64)}', 'booked', 'ai');
      UPDATE structured_outputs SET current_revision_id = 'sorev_upgrade_real' WHERE id = 'so_upgrade_real';
    `);
    await sql.unsafe(`
      INSERT INTO call_structured_output_pins (org_id, call_id, structured_output_id, revision_id)
      VALUES ('${orgId}', 'call_so_upgrade', 'so_upgrade_real', 'sorev_upgrade_real')
    `);

    // The same rows, claimed by a second organization: unrepresentable, not merely discouraged.
    await sql.unsafe(`INSERT INTO organizations (id, name, slug) VALUES ('org_so_other', 'Other', 'so-other')`);
    await expect(sql.unsafe(`
      INSERT INTO call_structured_output_pins (org_id, call_id, structured_output_id, revision_id)
      VALUES ('org_so_other', 'call_so_upgrade', 'so_upgrade_real', 'sorev_upgrade_real')
    `)).rejects.toThrow(/foreign key|violates/i);

    // And the pin cannot be retargeted afterwards: which definition a Call ran is history.
    await expect(sql.unsafe(`
      UPDATE call_structured_output_pins SET source = 'call_end' WHERE call_id = 'call_so_upgrade'
    `)).rejects.toThrow(/immutable/);
  });

  it("keeps migration numbering contiguous", async () => {
    const numbers = (await migrationNames()).map((name) => Number(name.slice(0, 4)));
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers[0]).toBe(1);
    expect(numbers[numbers.length - 1]).toBe(numbers.length);
  });
});
