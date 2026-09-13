import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { StructuredOutputRunService } from "../../src/modules/structured-outputs/structured-output-run.service.js";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";

/**
 * Structured Outputs at production volume.
 *
 * The shapes that matter are a busy day's backlog (1000 calls carrying 20 outputs each, so
 * 20,000 runs queued at once) and an account that has accumulated thousands of definitions.
 * Both are ordinary, and both are sizes at which a sequential scan stops being harmless.
 *
 * The rule defended here: no path in this domain scans `structured_output_runs` or
 * `structured_outputs` whole. The worker claim, the Call artifact read and the definition list
 * are each anchored on an index, and a plan that stops being so should fail this suite rather
 * than quietly become a production incident the first time an account gets busy.
 */

type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };
type ExplainDocument = { Plan: PlanNode; "Execution Time"?: number };

function explainDocument(row: Record<string, unknown>): ExplainDocument {
  const value = row["QUERY PLAN"] ?? Object.values(row)[0];
  if (!Array.isArray(value) || !value[0]) throw new Error(`Unexpected EXPLAIN payload: ${JSON.stringify(row)}`);
  return value[0] as ExplainDocument;
}

function walk(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(walk)];
}

/** Every relation this plan reads sequentially, so an assertion can name the offender. */
function sequentialScans(document: ExplainDocument): string[] {
  return walk(document.Plan)
    .filter((node) => node["Node Type"] === "Seq Scan")
    .map((node) => String(node["Relation Name"] ?? "unknown"));
}

let app: NestFastifyApplication;
let database: Database;
let runs: StructuredOutputRunService;

const ORG = "org_so_scale";
const OTHER_ORG = "org_so_scale_other";
const CALLS = 1_000;
const OUTPUTS_PER_CALL = 20;
const TOTAL_RUNS = CALLS * OUTPUTS_PER_CALL;
/** The calls whose runs are still waiting: the live backlog sitting on top of the day's history. */
const QUEUED_CALLS = 50;
const QUEUED_RUNS = QUEUED_CALLS * OUTPUTS_PER_CALL;
const EXTRA_DEFINITIONS = 3_000;

async function explain(query: string): Promise<ExplainDocument> {
  const rows = await database.db.execute(sql.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`));
  return explainDocument(rows[0] as Record<string, unknown>);
}

const exec = (statement: string) => database.db.execute(sql.raw(statement));

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  database = app.get(Database);
  runs = app.get(StructuredOutputRunService);

  // Seeded with set-based SQL rather than through the service. Twenty thousand runs created one
  // API call at a time would take longer than the suite is worth, and what is under test here
  // is the DATABASE's access paths -- the service's own correctness is proven elsewhere.
  await exec(`
    INSERT INTO organizations (id, name, slug) VALUES
      ('${ORG}', 'Scale', 'so-scale'), ('${OTHER_ORG}', 'Scale Other', 'so-scale-other');
    INSERT INTO users (id, email, email_normalized, password_hash)
      VALUES ('usr_so_scale', 'scale@example.com', 'scale@example.com', 'x');
    INSERT INTO assistants (id, org_id, name, transcriber, model, voice, analysis, advanced)
      VALUES ('asst_so_scale', '${ORG}', 'Scale assistant', '{}', '{}', '{}', '{}', '{}');
    INSERT INTO assistant_versions (id, org_id, assistant_id, version_number, label, source_revision,
                                    snapshot_schema_version, snapshot, snapshot_hash, published_at)
      VALUES ('asstv_so_scale', '${ORG}', 'asst_so_scale', 1, 'v1', 1, 3,
              '{"schemaVersion":3,"name":"Scale assistant","reusableTools":[],"tools":[],"files":[],"artifactPlan":{"structuredOutputs":[]}}',
              '${"c".repeat(64)}', now());
  `);

  // Each status change is paired with its transition row, because the calls table refuses a
  // status that its append-only history does not account for. That constraint is the reason a
  // realistic backlog cannot simply be INSERTed in its final state.
  await database.db.transaction(async (tx) => {
    await tx.execute(sql.raw(`
    SET CONSTRAINTS ALL DEFERRED;
    INSERT INTO calls (id, org_id, type, status, assistant_id, created_by_actor_type,
                       resolved_assistant_version_id, resolved_assistant_version_label, created_at)
    SELECT 'call_scale_' || g, '${ORG}', 'webCall', 'queued', 'asst_so_scale', 'user',
           'asstv_so_scale', 'v1', now() - (g || ' seconds')::interval
      FROM generate_series(1, ${CALLS}) AS g;
    INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, reason, actor_type)
    SELECT 'calltr_scale_' || g || '_1', '${ORG}', 'call_scale_' || g, 1, NULL, 'queued', 'call.queued', 'user'
      FROM generate_series(1, ${CALLS}) AS g;

    UPDATE calls SET status = 'in-progress', started_at = now() WHERE org_id = '${ORG}';
    INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, reason, actor_type)
    SELECT 'calltr_scale_' || g || '_2', '${ORG}', 'call_scale_' || g, 2, 'queued', 'in-progress', 'call.started', 'user'
      FROM generate_series(1, ${CALLS}) AS g;

    UPDATE calls SET status = 'ended', ended_at = now(), ended_reason = 'customer-ended-call'
      WHERE org_id = '${ORG}';
    INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, reason, actor_type)
    SELECT 'calltr_scale_' || g || '_3', '${ORG}', 'call_scale_' || g, 3, 'in-progress', 'ended', 'call.ended', 'user'
      FROM generate_series(1, ${CALLS}) AS g;
  `));
  });

  // The outputs actually attached to calls, plus a long tail of definitions the account has
  // accumulated and no longer runs -- which is what makes the list path worth measuring.
  await exec(`
    INSERT INTO structured_outputs (id, org_id, name, type, schema)
    SELECT 'so_scale_' || g, '${ORG}', 'output_' || g, 'ai', '{"type":"string"}'
      FROM generate_series(1, ${OUTPUTS_PER_CALL + EXTRA_DEFINITIONS}) AS g;
    INSERT INTO structured_output_revisions (id, org_id, structured_output_id, definition, definition_hash, name, type)
    SELECT 'sorev_scale_' || g, '${ORG}', 'so_scale_' || g,
           jsonb_build_object('name', 'output_' || g, 'type', 'ai', 'schema', '{"type":"string"}'::jsonb),
           lpad(to_hex(g), 64, '0'), 'output_' || g, 'ai'
      FROM generate_series(1, ${OUTPUTS_PER_CALL + EXTRA_DEFINITIONS}) AS g;
    UPDATE structured_outputs SET current_revision_id = replace(id, 'so_scale_', 'sorev_scale_')
     WHERE org_id = '${ORG}';
  `);

  /**
   * The steady state, not a uniform one: a day's completed work accumulated in the table, with
   * a live backlog on top of it.
   *
   * This distinction decides what the plan assertions below are even allowed to claim. If
   * EVERY row is queued, a sequential scan is the CORRECT plan -- the claim is reading the
   * whole table, and an index scan would be strictly slower. Asserting "no seq scan" against
   * that shape asserts the planner should be wrong. What production actually looks like is a
   * large table with a small eligible slice, and THAT is where an index either holds or the
   * worker degrades as history accumulates.
   */
  await exec(`
    INSERT INTO structured_output_runs (id, org_id, call_id, structured_output_id, revision_id,
                                        plan_key, origin, state, next_eligible_at,
                                        output_name, output_type, created_at, completed_at)
    SELECT 'sorun_scale_' || c || '_' || o, '${ORG}', 'call_scale_' || c,
           'so_scale_' || o, 'sorev_scale_' || o, 'so_scale_' || o, 'automatic',
           CASE WHEN c > ${CALLS - QUEUED_CALLS} THEN 'queued' ELSE 'succeeded' END,
           now() - (c || ' seconds')::interval, 'output_' || o, 'ai',
           now() - (c || ' seconds')::interval,
           CASE WHEN c > ${CALLS - QUEUED_CALLS} THEN NULL ELSE now() END
      FROM generate_series(1, ${CALLS}) AS c, generate_series(1, ${OUTPUTS_PER_CALL}) AS o;
  `);

  // Statistics, without which the planner is choosing from guesses and every assertion below
  // would be measuring the wrong thing.
  await exec(`ANALYZE structured_output_runs; ANALYZE structured_outputs; ANALYZE calls;`);
}, 300_000);

afterAll(async () => {
  await app?.close();
});

describe.sequential("structured outputs at production volume", () => {
  it("really did build the backlog under test", async () => {
    const rows = await database.db.execute(sql`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE state = 'queued')::int AS queued
        FROM structured_output_runs
    `);
    const [row] = rows as unknown as Array<{ total: number; queued: number }>;
    expect(row!.total).toBe(TOTAL_RUNS);
    expect(row!.queued).toBe(QUEUED_RUNS);
  });

  it("claims work without scanning the run table", async () => {
    const plan = await explain(`
      WITH eligible AS (
        SELECT id, org_id, created_at,
               ROW_NUMBER() OVER (PARTITION BY org_id ORDER BY next_eligible_at ASC, created_at ASC, id ASC) AS rn
          FROM structured_output_runs
         WHERE state = 'queued'
           AND attempts < max_attempts
           AND next_eligible_at <= clock_timestamp()
      )
      SELECT id FROM eligible WHERE rn <= 5 ORDER BY rn ASC, created_at ASC, id ASC LIMIT 25
    `);
    expect(sequentialScans(plan)).not.toContain("structured_output_runs");
  });

  it("claims a bounded batch in bounded time against a 20,000 run table", async () => {
    const started = Date.now();
    const claimed = await runs.claimRuns("worker-scale", { limit: 25, perOrg: 5, leaseMs: 30_000 });
    const elapsed = Date.now() - started;

    // Fairness caps the batch at `perOrg` per organization, and only one organization has work.
    expect(claimed.length).toBe(5);
    /**
     * The honest caveat this suite exists to record: the claim's window function must rank
     * every ELIGIBLE row within its organization, so its cost grows with the depth of the
     * BACKLOG -- not with the size of the batch, and not with the size of the table. The
     * partial index supplies that ordering without a sort. The bound below is deliberately
     * loose: it is a tripwire for the plan changing shape, not a benchmark.
     */
    expect(elapsed).toBeLessThan(2_000);
  });

  it("reads one call's results without scanning the run table", async () => {
    const plan = await explain(`
      SELECT * FROM structured_output_runs
       WHERE org_id = '${ORG}' AND call_id = 'call_scale_500'
       ORDER BY created_at, id
    `);
    expect(sequentialScans(plan)).not.toContain("structured_output_runs");
    // Twenty outputs read out of twenty thousand rows: the read touches its own call and
    // essentially nothing else.
    expect(plan.Plan["Actual Rows"]).toBe(OUTPUTS_PER_CALL);
  });

  it("lists definitions without scanning the definition table", async () => {
    const plan = await explain(`
      SELECT * FROM structured_outputs
       WHERE org_id = '${ORG}' AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC
       LIMIT 50
    `);
    expect(sequentialScans(plan)).not.toContain("structured_outputs");
  });

  it("finds a definition by name without scanning", async () => {
    const plan = await explain(`
      SELECT * FROM structured_outputs
       WHERE org_id = '${ORG}' AND name = 'output_2500' AND deleted_at IS NULL
    `);
    expect(sequentialScans(plan)).not.toContain("structured_outputs");
  });

  it("recovers expired leases without scanning the run table", async () => {
    const plan = await explain(`
      SELECT * FROM structured_output_runs
       WHERE state = 'running' AND lease_expires_at <= clock_timestamp()
       ORDER BY lease_expires_at
       LIMIT 50
    `);
    expect(sequentialScans(plan)).not.toContain("structured_output_runs");
  });

  it("still claims in bounded time with a 20,000 run burst all eligible at once", async () => {
    /**
     * The burst: a thousand calls' worth of work eligible simultaneously. No index helps here
     * and none should -- reading every eligible row IS the work the window function has to do,
     * so this asserts only that the claim stays bounded, which it does because the index
     * supplies that ordering rather than because anything is being skipped.
     *
     * The burst is NEW work rather than the completed runs reset, because a completed run is
     * immutable -- the trigger refuses it, correctly, and a test that needed that rule relaxed
     * would be testing a platform that does not exist.
     */
    await exec(`
      INSERT INTO structured_output_runs (id, org_id, call_id, structured_output_id, revision_id,
                                          plan_key, origin, state, next_eligible_at,
                                          output_name, output_type, created_at)
      SELECT 'sorun_burst_' || c || '_' || o, '${ORG}', 'call_scale_' || c,
             'so_scale_' || o, 'sorev_scale_' || o, 'so_scale_' || o, 'manual_rerun', 'queued',
             now() - (c || ' seconds')::interval, 'output_' || o, 'ai',
             now() - (c || ' seconds')::interval
        FROM generate_series(1, ${CALLS}) AS c, generate_series(1, ${OUTPUTS_PER_CALL}) AS o;
      ANALYZE structured_output_runs;
    `);

    const eligible = await database.db.execute(sql`
      SELECT count(*)::int AS queued FROM structured_output_runs WHERE state = 'queued'
    `);
    expect((eligible as unknown as Array<{ queued: number }>)[0]!.queued)
      .toBe(QUEUED_RUNS + TOTAL_RUNS - 5);

    const started = Date.now();
    const claimed = await runs.claimRuns("worker-burst", { limit: 25, perOrg: 5, leaseMs: 30_000 });
    const elapsed = Date.now() - started;

    expect(claimed.length).toBe(5);
    expect(elapsed).toBeLessThan(5_000);
  });

  it("keeps one organization's backlog from starving another", async () => {
    // A second organization with a single call's worth of work, arriving AFTER twenty thousand
    // runs are already queued. Strict FIFO would bury it; the claim must not.
    await exec(`
      INSERT INTO assistants (id, org_id, name, transcriber, model, voice, analysis, advanced)
        VALUES ('asst_so_scale_b', '${OTHER_ORG}', 'Other', '{}', '{}', '{}', '{}', '{}');
      INSERT INTO assistant_versions (id, org_id, assistant_id, version_number, label, source_revision,
                                      snapshot_schema_version, snapshot, snapshot_hash, published_at)
        VALUES ('asstv_so_scale_b', '${OTHER_ORG}', 'asst_so_scale_b', 1, 'v1', 1, 3,
                '{"schemaVersion":3,"name":"Other","reusableTools":[],"tools":[],"files":[],"artifactPlan":{"structuredOutputs":[]}}',
                '${"d".repeat(64)}', now());
      INSERT INTO structured_outputs (id, org_id, name, type, schema)
        VALUES ('so_scale_b', '${OTHER_ORG}', 'quiet', 'ai', '{"type":"string"}');
      INSERT INTO structured_output_revisions (id, org_id, structured_output_id, definition, definition_hash, name, type)
        VALUES ('sorev_scale_b', '${OTHER_ORG}', 'so_scale_b',
                '{"name":"quiet","type":"ai","schema":{"type":"string"}}', '${"e".repeat(64)}', 'quiet', 'ai');
    `);

    // Walked to a terminal state like every other call, because a non-terminal web call is
    // required to own a dispatcher job -- another invariant a hand-built row cannot skip.
    await database.db.transaction(async (tx) => {
      await tx.execute(sql.raw(`
        SET CONSTRAINTS ALL DEFERRED;
        INSERT INTO calls (id, org_id, type, status, assistant_id, created_by_actor_type,
                           resolved_assistant_version_id, resolved_assistant_version_label)
          VALUES ('call_scale_b', '${OTHER_ORG}', 'webCall', 'queued', 'asst_so_scale_b', 'user',
                  'asstv_so_scale_b', 'v1');
        INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, reason, actor_type)
          VALUES ('calltr_scale_b_1', '${OTHER_ORG}', 'call_scale_b', 1, NULL, 'queued', 'call.queued', 'user');
        UPDATE calls SET status = 'in-progress', started_at = now() WHERE id = 'call_scale_b';
        INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, reason, actor_type)
          VALUES ('calltr_scale_b_2', '${OTHER_ORG}', 'call_scale_b', 2, 'queued', 'in-progress', 'call.started', 'user');
        UPDATE calls SET status = 'ended', ended_at = now(), ended_reason = 'customer-ended-call'
          WHERE id = 'call_scale_b';
        INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, reason, actor_type)
          VALUES ('calltr_scale_b_3', '${OTHER_ORG}', 'call_scale_b', 3, 'in-progress', 'ended', 'call.ended', 'user');
      `));
    });

    await exec(`
      INSERT INTO structured_output_runs (id, org_id, call_id, structured_output_id, revision_id,
                                          plan_key, origin, state, output_name, output_type)
        VALUES ('sorun_scale_b', '${OTHER_ORG}', 'call_scale_b', 'so_scale_b', 'sorev_scale_b',
                'so_scale_b', 'automatic', 'queued', 'quiet', 'ai');
      ANALYZE structured_output_runs;
    `);

    const claimed = await runs.claimRuns("worker-fair", { limit: 25, perOrg: 5, leaseMs: 30_000 });
    expect(claimed.map((entry) => entry.run.id)).toContain("sorun_scale_b");
  });
});
