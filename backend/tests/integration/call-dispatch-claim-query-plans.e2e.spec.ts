import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  closeDispatcherHarness,
  createDispatcherHarness,
  createScheduledBatch,
  createTenant,
} from "../helpers/dispatcher-phase1b21.js";

type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };
type ExplainDocument = {
  Plan: PlanNode;
  "Planning Time"?: number;
  "Execution Time"?: number;
};

function explainDocument(row: Record<string, unknown>): ExplainDocument {
  const value = row["QUERY PLAN"] ?? Object.values(row)[0];
  if (!Array.isArray(value) || !value[0] || typeof value[0] !== "object") {
    throw new Error(`Unexpected EXPLAIN JSON payload: ${JSON.stringify(row)}`);
  }
  return value[0] as ExplainDocument;
}

function walk(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(walk)];
}

function assertBoundedPlan(document: ExplainDocument, fixtureRows: number, maxExecutionMs: number): void {
  expect(document["Execution Time"]).toBeTypeOf("number");
  expect(document["Execution Time"]!).toBeLessThan(maxExecutionMs);
  const nodes = walk(document.Plan);
  for (const node of nodes) {
    const actualRows = Number(node["Actual Rows"] ?? 0);
    const loops = Number(node["Actual Loops"] ?? 1);
    // This deliberately does not require a specific planner node. It rejects pathological row
    // multiplication while allowing PostgreSQL to choose an index scan, bitmap scan, or a cheap
    // sequential scan for small/clustered fixtures.
    expect(
      actualRows * Math.max(1, loops),
      `pathological row multiplication: ${JSON.stringify(node)}`,
    ).toBeLessThanOrEqual(fixtureRows * 20);
    if (typeof node["Sort Space Type"] === "string") {
      expect(node["Sort Space Type"]).not.toBe("Disk");
    }
  }
}

describe.sequential("Phase 1B.2.1 dispatcher query-plan guardrails", () => {
  let harness: DispatcherHarness;
  let orgIds: string[] = [];
  let eligibleAt: Date;

  beforeAll(async () => {
    harness = await createDispatcherHarness();
    eligibleAt = new Date(Date.now() + 3_600_000);
    const latestAt = new Date(eligibleAt.getTime() + 3_600_000);
    for (let index = 0; index < 3; index += 1) {
      const tenant = await createTenant(harness, `plan-${index}`, { phoneNumber: `+14155555${String(100 + index).padStart(3, "0")}` });
      orgIds.push(tenant.orgId);
      await createScheduledBatch(harness, tenant, eligibleAt, latestAt, 1000);
    }
  });

  afterAll(async () => {
    await closeDispatcherHarness(harness);
  });

  it("keeps candidate-organization selection bounded at realistic multi-tenant backlog cardinality", async () => {
    const now = eligibleAt.toISOString();
    const rows = await harness.sql<Record<string, unknown>[]>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      WITH eligible_organizations AS MATERIALIZED (
        SELECT
          j.org_id,
          min(GREATEST(j.next_eligible_at, COALESCE(c.schedule_earliest_at, j.next_eligible_at))) AS effective_eligible_at
        FROM call_dispatch_jobs j
        JOIN calls c ON c.id = j.call_id AND c.org_id = j.org_id
        WHERE j.state IN ('pending', 'retry_wait')
          AND j.attempt_count < j.max_attempts
          AND c.status IN ('scheduled', 'queued')
          AND c.type <> 'inboundPhoneCall'
          AND (c.schedule_earliest_at IS NULL OR c.schedule_earliest_at <= ${now})
          AND (
            j.next_eligible_at <= ${now}
            OR (c.schedule_latest_at IS NOT NULL AND c.schedule_latest_at < ${now})
          )
        GROUP BY j.org_id
      )
      SELECT eligible.org_id
      FROM eligible_organizations eligible
      JOIN organization_concurrency_limits l ON l.org_id = eligible.org_id
      ORDER BY
        l.last_dispatch_turn ASC,
        eligible.effective_eligible_at ASC,
        eligible.org_id ASC
      LIMIT 32
    `;
    const document = explainDocument(rows[0]!);
    assertBoundedPlan(document, 3000, 2_000);
    expect(Number(document.Plan["Actual Rows"] ?? 0)).toBeLessThanOrEqual(32);
  });

  it("keeps within-organization job selection bounded and deterministically limited to one row", async () => {
    const now = eligibleAt.toISOString();
    const rows = await harness.sql<Record<string, unknown>[]>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT c.id AS call_id, j.id AS job_id
      FROM call_dispatch_jobs j
      JOIN calls c ON c.id = j.call_id AND c.org_id = j.org_id
      WHERE j.org_id = ${orgIds[0]!}
        AND j.state IN ('pending', 'retry_wait')
        AND j.attempt_count < j.max_attempts
        AND c.status IN ('scheduled', 'queued')
        AND c.type <> 'inboundPhoneCall'
        AND (c.schedule_earliest_at IS NULL OR c.schedule_earliest_at <= ${now})
        AND (
          j.next_eligible_at <= ${now}
          OR (c.schedule_latest_at IS NOT NULL AND c.schedule_latest_at < ${now})
        )
      ORDER BY
        GREATEST(j.next_eligible_at, COALESCE(c.schedule_earliest_at, j.next_eligible_at)) ASC,
        j.created_at ASC,
        j.id ASC
      LIMIT 1
    `;
    const document = explainDocument(rows[0]!);
    assertBoundedPlan(document, 1000, 1_000);
    expect(Number(document.Plan["Actual Rows"] ?? 0)).toBeLessThanOrEqual(1);
  });

  it("keeps organization capacity admission an O(1)-sized authoritative row lookup instead of a lease-history count", async () => {
    const rows = await harness.sql<Record<string, unknown>[]>`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT concurrency_limit, active_lease_count, last_dispatch_turn
      FROM organization_concurrency_limits
      WHERE org_id = ${orgIds[0]!}
      FOR UPDATE
    `;
    const document = explainDocument(rows[0]!);
    assertBoundedPlan(document, 3, 250);
    expect(Number(document.Plan["Actual Rows"] ?? 0)).toBeLessThanOrEqual(1);

    const indexes = await harness.sql<{ indexname: string }[]>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename IN ('call_dispatch_jobs', 'organization_concurrency_limits')
    `;
    const names = new Set(indexes.map((row) => row.indexname));
    expect(names.has("call_dispatch_jobs_org_state_eligible_idx")).toBe(true);
    expect([...names].some((name) => name.includes("organization_concurrency_limits_pkey"))).toBe(true);
  });
});
