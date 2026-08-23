import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Database } from "../../src/common/db/database.js";
import { phoneNumbers } from "../../src/common/db/schema.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

const PERF_ROWS = 6_000;
const ELIGIBLE_ROWS = 40;
const CAPACITY_HISTORY_ROWS = 4_000;
const ACTIVE_CAPACITY_ROWS = 12;
const EXECUTION_THRESHOLD_MS = 1_000;

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

async function signup(app: NestFastifyApplication) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: {
      email: "dispatch-plan@example.com",
      password: "correct-horse-battery-staple",
      organizationName: "Dispatch Plan Org",
    },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

async function createAssistant(app: NestFastifyApplication, cookie: string) {
  const created = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Dispatch plan assistant" },
  });
  expect(created.statusCode).toBe(201);
  const assistant = json<any>(created);
  const published = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);
  return assistant;
}

type ExplainEvidence = {
  executionTimeMs: number;
  text: string;
};

function explainEvidence(rows: readonly Record<string, unknown>[]): ExplainEvidence {
  const first = rows[0];
  expect(first).toBeTruthy();
  const raw = Object.values(first!)[0];
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  const document = Array.isArray(parsed) ? parsed[0] : parsed;
  const executionTime = Number((document as Record<string, unknown>)["Execution Time"] ?? Number.NaN);
  return { executionTimeMs: executionTime, text: JSON.stringify(document) };
}

describe.sequential("Phase 1B.2.1 dispatcher PostgreSQL query plans", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let orgId = "";
  let assistantId = "";
  const phoneNumberId = "pn_dispatch_plan";
  const eligibilityAt = new Date("2035-01-01T00:00:00.000Z");

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    const owner = await signup(app);
    orgId = owner.body.organization.id;
    assistantId = (await createAssistant(app, owner.cookie)).id;
    await db.db.insert(phoneNumbers).values({
      id: phoneNumberId, orgId, provider: "test", number: "+14155558000", name: "Plan number",
    });
    await db.client`UPDATE organization_concurrency_limits SET concurrency_limit = 100000 WHERE org_id = ${orgId}`;

    // Performance fixtures are semantically shaped like valid dispatcher history but are loaded
    // with user triggers disabled to avoid measuring fixture construction. Foreign keys/checks stay
    // enabled; correctness of these triggers is covered by the adversarial suites.
    await db.client.begin(async (tx) => {
      await tx`SET LOCAL synchronous_commit = off`;
      await tx`ALTER TABLE calls DISABLE TRIGGER USER`;
      await tx`ALTER TABLE call_dispatch_jobs DISABLE TRIGGER USER`;
      await tx`ALTER TABLE call_dispatch_attempts DISABLE TRIGGER USER`;
      await tx`ALTER TABLE call_concurrency_leases DISABLE TRIGGER USER`;

      await tx.unsafe(`
        INSERT INTO calls (
          id, org_id, created_by_actor_type, type, status, assistant_id, target_kind,
          phone_number_id, customer, assistant_overrides, schedule_earliest_at, schedule_latest_at,
          cost_micros, created_at, updated_at
        )
        SELECT
          'call_plan_' || g, $1, 'system', 'outboundPhoneCall', 'scheduled', $2, 'assistant',
          $3, jsonb_build_object('number', '+14155' || lpad(g::text, 6, '0')), '{}'::jsonb,
          $4::timestamptz,
          $4::timestamptz + interval '1 day',
          0,
          $4::timestamptz - (g * interval '1 millisecond'),
          $4::timestamptz - (g * interval '1 millisecond')
        FROM generate_series(1, $5::int) AS g
      `, [orgId, assistantId, phoneNumberId, eligibilityAt, PERF_ROWS]);

      await tx.unsafe(`
        INSERT INTO call_dispatch_jobs (
          id, org_id, call_id, state, next_eligible_at, attempt_count, max_attempts,
          provider_idempotency_key, created_at, updated_at
        )
        SELECT
          'calldj_plan_' || g,
          $1,
          'call_plan_' || g,
          'pending',
          CASE WHEN g <= $2::int THEN $3::timestamptz ELSE $3::timestamptz + interval '30 days' END,
          0, 8,
          'plan-transport-idem-' || g,
          $3::timestamptz - (g * interval '1 millisecond'),
          $3::timestamptz - (g * interval '1 millisecond')
        FROM generate_series(1, $4::int) AS g
      `, [orgId, ELIGIBLE_ROWS, eligibilityAt, PERF_ROWS]);

      await tx.unsafe(`
        INSERT INTO calls (
          id, org_id, created_by_actor_type, type, status, assistant_id, target_kind,
          assistant_overrides, cost_micros, ended_at, ended_reason, created_at, updated_at
        )
        SELECT
          'call_capacity_hist_' || g, $1, 'system', 'webCall', 'ended', $2, 'assistant',
          '{}'::jsonb, 0, $3::timestamptz, 'completed',
          $3::timestamptz - (g * interval '1 millisecond'), $3::timestamptz
        FROM generate_series(1, $4::int) AS g
      `, [orgId, assistantId, eligibilityAt, CAPACITY_HISTORY_ROWS]);
      await tx.unsafe(`
        INSERT INTO call_dispatch_jobs (
          id, org_id, call_id, state, next_eligible_at, attempt_count, max_attempts,
          active_attempt_id, provider_idempotency_key, completed_at, created_at, updated_at
        )
        SELECT
          'calldj_capacity_hist_' || g, $1, 'call_capacity_hist_' || g, 'completed', $2::timestamptz,
          1, 8, NULL, 'capacity-hist-idem-' || g, $2::timestamptz,
          $2::timestamptz - (g * interval '1 millisecond'), $2::timestamptz
        FROM generate_series(1, $3::int) AS g
      `, [orgId, eligibilityAt, CAPACITY_HISTORY_ROWS]);
      await tx.unsafe(`
        INSERT INTO call_dispatch_attempts (
          id, org_id, job_id, call_id, sequence, state, worker_id, lease_token_hash,
          lease_started_at, lease_expires_at, completed_at, created_at, updated_at
        )
        SELECT
          'callda_capacity_hist_' || g, $1, 'calldj_capacity_hist_' || g, 'call_capacity_hist_' || g,
          1, 'completed', 'plan-worker', repeat('a', 64), $2::timestamptz - interval '2 minutes',
          $2::timestamptz - interval '1 minute', $2::timestamptz,
          $2::timestamptz - interval '2 minutes', $2::timestamptz
        FROM generate_series(1, $3::int) AS g
      `, [orgId, eligibilityAt, CAPACITY_HISTORY_ROWS]);
      await tx.unsafe(`
        UPDATE call_dispatch_jobs j
        SET active_attempt_id = 'callda_capacity_hist_' || substring(j.id from '([0-9]+)$')
        WHERE j.id LIKE 'calldj_capacity_hist_%'
      `);
      await tx.unsafe(`
        INSERT INTO call_concurrency_leases (
          id, org_id, job_id, attempt_id, call_id, worker_id, lease_token_hash,
          acquired_at, expires_at, last_heartbeat_at, released_at, release_reason, created_at, updated_at
        )
        SELECT
          'callcl_capacity_hist_' || g, $1, 'calldj_capacity_hist_' || g, 'callda_capacity_hist_' || g,
          'call_capacity_hist_' || g, 'plan-worker', repeat('a', 64),
          $2::timestamptz - interval '2 minutes', $2::timestamptz - interval '1 minute',
          $2::timestamptz - interval '2 minutes', $2::timestamptz, 'completed',
          $2::timestamptz - interval '2 minutes', $2::timestamptz
        FROM generate_series(1, $3::int) AS g
      `, [orgId, eligibilityAt, CAPACITY_HISTORY_ROWS]);

      await tx.unsafe(`
        INSERT INTO calls (
          id, org_id, created_by_actor_type, type, status, assistant_id, target_kind,
          assistant_overrides, cost_micros, created_at, updated_at
        )
        SELECT 'call_capacity_active_' || g, $1, 'system', 'webCall', 'queued', $2, 'assistant',
          '{}'::jsonb, 0, $3::timestamptz, $3::timestamptz
        FROM generate_series(1, $4::int) AS g
      `, [orgId, assistantId, eligibilityAt, ACTIVE_CAPACITY_ROWS]);
      await tx.unsafe(`
        INSERT INTO call_dispatch_jobs (
          id, org_id, call_id, state, next_eligible_at, attempt_count, max_attempts,
          provider_idempotency_key, created_at, updated_at
        )
        SELECT 'calldj_capacity_active_' || g, $1, 'call_capacity_active_' || g, 'leased', $2::timestamptz,
          1, 8, 'capacity-active-idem-' || g, $2::timestamptz, $2::timestamptz
        FROM generate_series(1, $3::int) AS g
      `, [orgId, eligibilityAt, ACTIVE_CAPACITY_ROWS]);
      await tx.unsafe(`
        INSERT INTO call_dispatch_attempts (
          id, org_id, job_id, call_id, sequence, state, worker_id, lease_token_hash,
          lease_started_at, lease_expires_at, created_at, updated_at
        )
        SELECT 'callda_capacity_active_' || g, $1, 'calldj_capacity_active_' || g, 'call_capacity_active_' || g,
          1, 'leased', 'plan-worker', repeat('b', 64), $2::timestamptz,
          $2::timestamptz + interval '1 day', $2::timestamptz, $2::timestamptz
        FROM generate_series(1, $3::int) AS g
      `, [orgId, eligibilityAt, ACTIVE_CAPACITY_ROWS]);
      await tx.unsafe(`
        UPDATE call_dispatch_jobs j
        SET active_attempt_id = 'callda_capacity_active_' || substring(j.id from '([0-9]+)$')
        WHERE j.id LIKE 'calldj_capacity_active_%'
      `);
      await tx.unsafe(`
        INSERT INTO call_concurrency_leases (
          id, org_id, job_id, attempt_id, call_id, worker_id, lease_token_hash,
          acquired_at, expires_at, last_heartbeat_at, created_at, updated_at
        )
        SELECT 'callcl_capacity_active_' || g, $1, 'calldj_capacity_active_' || g, 'callda_capacity_active_' || g,
          'call_capacity_active_' || g, 'plan-worker', repeat('b', 64), $2::timestamptz,
          $2::timestamptz + interval '1 day', $2::timestamptz, $2::timestamptz, $2::timestamptz
        FROM generate_series(1, $3::int) AS g
      `, [orgId, eligibilityAt, ACTIVE_CAPACITY_ROWS]);

      await tx`ALTER TABLE call_concurrency_leases ENABLE TRIGGER USER`;
      await tx`ALTER TABLE call_dispatch_attempts ENABLE TRIGGER USER`;
      await tx`ALTER TABLE call_dispatch_jobs ENABLE TRIGGER USER`;
      await tx`ALTER TABLE calls ENABLE TRIGGER USER`;
    });
    await db.client`ANALYZE calls`;
    await db.client`ANALYZE call_dispatch_jobs`;
    await db.client`ANALYZE call_concurrency_leases`;
  }, 90_000);

  afterAll(async () => { await app?.close(); });

  it("keeps candidate-organization selection below the explicit regression threshold", async () => {
    const rows = await db.client.unsafe(`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT j.org_id
      FROM call_dispatch_jobs j
      JOIN calls c ON c.id = j.call_id AND c.org_id = j.org_id
      JOIN organization_concurrency_limits l ON l.org_id = j.org_id
      WHERE j.state IN ('pending', 'retry_wait')
        AND j.next_eligible_at <= $1::timestamptz
        AND j.attempt_count < j.max_attempts
        AND c.type <> 'inboundPhoneCall'
        AND (
          c.status = 'queued'
          OR (c.status = 'scheduled' AND c.schedule_earliest_at IS NOT NULL AND c.schedule_earliest_at <= $1::timestamptz)
        )
      GROUP BY j.org_id, l.last_dispatch_turn_at
      ORDER BY l.last_dispatch_turn_at ASC NULLS FIRST, min(j.next_eligible_at) ASC, j.org_id ASC
      LIMIT 1
    `, [eligibilityAt]);
    const evidence = explainEvidence(rows as unknown as Record<string, unknown>[]);
    expect(evidence.executionTimeMs).toBeLessThan(EXECUTION_THRESHOLD_MS);
    expect(evidence.text).toContain("call_dispatch_jobs");
  });

  it("uses the org/state/eligibility ordering index for per-organization selection", async () => {
    const rows = await db.client.unsafe(`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT c.id AS call_id, j.id AS job_id
      FROM call_dispatch_jobs j
      JOIN calls c ON c.id = j.call_id AND c.org_id = j.org_id
      WHERE j.org_id = $1
        AND j.state IN ('pending', 'retry_wait')
        AND j.next_eligible_at <= $2::timestamptz
        AND j.attempt_count < j.max_attempts
        AND c.type <> 'inboundPhoneCall'
        AND (
          c.status = 'queued'
          OR (c.status = 'scheduled' AND c.schedule_earliest_at IS NOT NULL AND c.schedule_earliest_at <= $2::timestamptz)
        )
      ORDER BY j.next_eligible_at ASC, j.created_at ASC, j.id ASC
      LIMIT 1
    `, [orgId, eligibilityAt]);
    const evidence = explainEvidence(rows as unknown as Record<string, unknown>[]);
    expect(evidence.executionTimeMs).toBeLessThan(EXECUTION_THRESHOLD_MS);
    expect(evidence.text).toContain("call_dispatch_jobs_org_state_eligible_idx");
  });

  it("uses the organization active-lease index for authoritative capacity counting", async () => {
    const rows = await db.client.unsafe(`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT count(*)::int
      FROM call_concurrency_leases
      WHERE org_id = $1 AND released_at IS NULL
    `, [orgId]);
    const evidence = explainEvidence(rows as unknown as Record<string, unknown>[]);
    expect(evidence.executionTimeMs).toBeLessThan(EXECUTION_THRESHOLD_MS);
    expect(evidence.text).toContain("call_concurrency_leases_org_active_idx");
  });
});
