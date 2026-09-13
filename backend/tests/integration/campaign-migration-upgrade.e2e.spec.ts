import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";

/**
 * The Campaign migrations against a REAL, POPULATED database.
 *
 * Every other suite recreates the schema and meets empty tables, which is the one shape where a
 * migration cannot fail: no CHECK can be violated by rows that do not exist, and no new unique
 * index can collide with data that is not there. A deployment upgrade is the opposite
 * situation, and it is the situation that actually happens.
 *
 * So this builds a database at migration 0077 -- the head before Campaigns -- seeds the row
 * shapes a live deployment would already hold, and then applies 0078 through 0082. The seeded
 * data is re-checked afterwards, because "the migration succeeded" and "the existing data
 * survived intact" are different claims.
 *
 * The seed deliberately includes phone numbers, because 0078 adds a UNIQUE index to
 * `phone_numbers` that existing rows have to satisfy.
 */

const MIGRATIONS = path.resolve(import.meta.dirname, "../../migrations");
const UPGRADE_DATABASE = "acalys_campaign_upgrade";
const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "postgres://acalys:acalys@127.0.0.1:5432/acalys_test";

function upgradeUrl(): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${UPGRADE_DATABASE}`;
  return url.toString();
}

async function migrationNames(): Promise<string[]> {
  return (await readdir(MIGRATIONS)).filter((name) => name.endsWith(".sql")).sort();
}

describe.sequential("campaign migrations upgrade an existing deployment", () => {
  let sql: ReturnType<typeof postgres>;
  const orgId = "org_upgrade";

  beforeAll(async () => {
    const admin = postgres(ADMIN_URL, { max: 1, prepare: false });
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${UPGRADE_DATABASE}`);
      await admin.unsafe(`CREATE DATABASE ${UPGRADE_DATABASE}`);
    } finally {
      await admin.end({ timeout: 5 });
    }

    sql = postgres(upgradeUrl(), { max: 1, prepare: false });

    // Build the schema up to 0077 ONLY: the state a deployment running today is in.
    for (const name of await migrationNames()) {
      if (Number(name.slice(0, 4)) > 77) break;
      await sql.unsafe(await readFile(path.join(MIGRATIONS, name), "utf8"));
    }
  }, 180_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("seeds the resources a real deployment already holds", async () => {
    await sql.unsafe(`
      BEGIN;
      SET CONSTRAINTS ALL DEFERRED;
      INSERT INTO organizations (id, name, slug) VALUES ('${orgId}', 'Upgrade', 'upgrade');
      INSERT INTO assistants (id, org_id, name, transcriber, model, voice, analysis, advanced)
      VALUES ('asst_upgrade', '${orgId}', 'Existing assistant', '{}', '{}', '{}', '{}', '{}');
      -- The Squad domain requires its entry assistant to be one of its members, so the seed
      -- creates a coherent Squad rather than a row that only looks like one.
      INSERT INTO squads (id, org_id, name, entry_assistant_id)
      VALUES ('squad_upgrade', '${orgId}', 'Existing squad', 'asst_upgrade');
      INSERT INTO squad_members (id, org_id, squad_id, member_name, assistant_id, position)
      VALUES ('sqm_upgrade', '${orgId}', 'squad_upgrade', 'entry', 'asst_upgrade', 0);
      INSERT INTO phone_numbers (id, org_id, provider, number, name)
      VALUES ('pn_upgrade', '${orgId}', 'twilio', '+14155559100', 'Existing number'),
             ('pn_upgrade2', '${orgId}', 'twilio', '+14155559101', 'Second number');
      -- ON CONFLICT because creating an organization already provisions this row. Without it
      -- the whole seed statement rolls back, and every later assertion fails for a reason that
      -- has nothing to do with the migration under test.
      INSERT INTO organization_concurrency_limits (org_id, concurrency_limit) VALUES ('${orgId}', 10)
        ON CONFLICT (org_id) DO NOTHING;
      COMMIT;
    `);

    // A Call with its dispatcher rows and transition history, exactly as the Call domain's own
    // invariants require -- so the seed is a state the platform could really be in.
    await sql.unsafe(`
      BEGIN;
      SET CONSTRAINTS ALL DEFERRED;
      INSERT INTO calls (id, org_id, type, status, assistant_id, phone_number_id, customer,
                         created_by_actor_type, schedule_earliest_at)
      VALUES ('call_upgrade', '${orgId}', 'outboundPhoneCall', 'scheduled', 'asst_upgrade', 'pn_upgrade',
              '{"number":"+14155559200"}', 'user', now() + interval '1 hour');
      INSERT INTO call_dispatch_jobs (id, org_id, call_id, state, next_eligible_at, provider_idempotency_key)
      VALUES ('calldj_upgrade', '${orgId}', 'call_upgrade', 'pending', now() + interval '1 hour', 'k-upgrade');
      INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, reason, actor_type)
      VALUES ('calltr_upgrade', '${orgId}', 'call_upgrade', 1, NULL, 'scheduled', 'call.scheduled', 'user');
      COMMIT;
    `);

    const [calls] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM calls`;
    expect(calls!.count).toBe(1);
  });

  it("applies 0078 through 0082 against that populated database", async () => {
    const campaignMigrations = (await migrationNames()).filter((name) => {
      const number = Number(name.slice(0, 4));
      return number >= 78 && number <= 82;
    });
    expect(campaignMigrations.length).toBe(5);

    for (const name of campaignMigrations) {
      await sql.unsafe(await readFile(path.join(MIGRATIONS, name), "utf8"));
    }

    const tables = await sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name LIKE 'campaign%'
      ORDER BY table_name
    `;
    expect(tables.map((row) => row.table_name)).toEqual([
      "campaign_capacity_leases",
      "campaign_contacts",
      "campaign_server_headers",
      "campaign_server_message_deliveries",
      "campaign_server_messages",
      "campaign_state_transitions",
      "campaigns",
    ]);
  });

  it("swaps the dialed index for the rollup index the duration/cost sort needs", async () => {
    // 0082 drops an index 0081 created and puts a covering one in its place. Applying it to a
    // populated database is the only place the DROP can meet rows, and a rollup index that
    // silently failed to appear would turn the sort into a sequential scan rather than an error.
    const indexes = await sql<{ relname: string }[]>`
      SELECT i.relname FROM pg_index x
      JOIN pg_class c ON c.oid = x.indrelid
      JOIN pg_class i ON i.oid = x.indexrelid
      WHERE c.relname = 'campaign_contacts' AND i.relname LIKE '%dialed%' OR i.relname LIKE '%rollup%'
    `;
    const names = indexes.map((row) => row.relname);
    expect(names).toContain("campaign_contacts_call_rollup_idx");
    expect(names).not.toContain("campaign_contacts_dialed_idx");
  });

  it("adds the phone-number tenancy key existing rows had to satisfy", async () => {
    // 0078 adds UNIQUE (org_id, id) to a table that already had rows. An upgrade is the only
    // place that can fail, and it is the place an empty-schema suite cannot reach.
    const [index] = await sql<{ indexdef: string }[]>`
      SELECT pg_get_indexdef(i.oid) AS indexdef
      FROM pg_index x JOIN pg_class c ON c.oid = x.indrelid JOIN pg_class i ON i.oid = x.indexrelid
      WHERE c.relname = 'phone_numbers' AND i.relname = 'phone_numbers_org_id_id_uidx'
    `;
    expect(index?.indexdef).toContain("org_id, id");
  });

  it("leaves every pre-existing row untouched", async () => {
    const [org] = await sql<{ name: string }[]>`SELECT name FROM organizations WHERE id = ${orgId}`;
    expect(org!.name).toBe("Upgrade");
    const [assistant] = await sql<{ name: string }[]>`SELECT name FROM assistants WHERE id = 'asst_upgrade'`;
    expect(assistant!.name).toBe("Existing assistant");
    const [squad] = await sql<{ name: string }[]>`SELECT name FROM squads WHERE id = 'squad_upgrade'`;
    expect(squad!.name).toBe("Existing squad");
    const [call] = await sql<{ status: string; customer: unknown }[]>`
      SELECT status, customer FROM calls WHERE id = 'call_upgrade'`;
    expect(call!.status).toBe("scheduled");
    expect(call!.customer).toEqual({ number: "+14155559200" });
    const [job] = await sql<{ state: string }[]>`SELECT state FROM call_dispatch_jobs WHERE id = 'calldj_upgrade'`;
    expect(job!.state).toBe("pending");
    const [numbers] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM phone_numbers`;
    expect(numbers!.count).toBe(2);
  });

  it("accepts a campaign against the pre-existing resources", async () => {
    // The real proof that the upgrade produced a WORKING schema rather than merely a present
    // one: a campaign referencing rows that existed before campaigns did.
    await sql.unsafe(`
      INSERT INTO campaigns (id, org_id, name, target_kind, assistant_id, phone_number_mode,
                             phone_number_id, status, created_by_actor_type, started_at)
      VALUES ('camp_upgrade', '${orgId}', 'Post-upgrade', 'assistant', 'asst_upgrade', 'single',
              'pn_upgrade', 'in-progress', 'user', now());
      INSERT INTO campaign_contacts (id, org_id, campaign_id, position, phone_number_id, number)
      VALUES ('cont_upgrade', '${orgId}', 'camp_upgrade', 0, 'pn_upgrade', '+14155559300');
    `);
    const [contact] = await sql<{ status: string }[]>`
      SELECT status FROM campaign_contacts WHERE id = 'cont_upgrade'`;
    expect(contact!.status).toBe("contact.pending");
  });

  it("carries its invariants onto the upgraded database", async () => {
    // The triggers and constraints do not merely exist, they FIRE -- on a database that was
    // upgraded rather than created.
    await expect(sql.unsafe(`UPDATE campaigns SET name = 'Renamed' WHERE id = 'camp_upgrade'`))
      .rejects.toThrow(/immutable after creation/);
    await expect(sql.unsafe(`
      INSERT INTO campaign_contacts (id, org_id, campaign_id, position, phone_number_id, number)
      VALUES ('cont_dupe', '${orgId}', 'camp_upgrade', 0, 'pn_upgrade', '+14155559310')
    `)).rejects.toThrow();
    await expect(sql.unsafe(`
      INSERT INTO campaign_contacts (id, org_id, campaign_id, position, phone_number_id, number)
      VALUES ('cont_cross', 'org_upgrade', 'camp_upgrade', 1, 'pn_does_not_exist', '+14155559320')
    `)).rejects.toThrow();
  });

  it("keeps migration numbering contiguous, so no branch collided", async () => {
    const numbers = (await migrationNames()).map((name) => Number(name.slice(0, 4)));
    // No duplicates and no gaps: a collision with another branch shows up here rather than as a
    // mysterious ordering bug in somebody's deployment.
    expect(new Set(numbers).size).toBe(numbers.length);
    // Contiguous from 0001, so the head is the count. Asserting a LITERAL head here made every
    // later migration -- on any branch, in any domain -- fail this campaign test until somebody
    // bumped a number, which taught the reader that the failure is noise. The collision it
    // exists to catch is a duplicate or a gap, and both are still caught exactly as before.
    expect(numbers[0]).toBe(1);
    expect(numbers[numbers.length - 1]).toBe(numbers.length);
    for (let index = 1; index < numbers.length; index += 1) {
      expect(numbers[index]! - numbers[index - 1]!).toBe(1);
    }
  });
});
