import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq } from "drizzle-orm";
import postgres, { type Sql } from "postgres";
import { expect } from "vitest";
import { Database } from "../../src/common/db/database.js";
import { phoneNumbers } from "../../src/common/db/schema.js";
import { CallDispatcherService } from "../../src/modules/calls/call-dispatcher.service.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "./integration-app.js";

export function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

export type DispatcherTenant = {
  cookie: string;
  orgId: string;
  assistantId: string;
  assistantEtag: string;
  phoneNumberId: string;
};

export type DispatcherHarness = {
  app: NestFastifyApplication;
  db: Database;
  dispatcher: CallDispatcherService;
  callService: CallService;
  sql: Sql;
};

export async function createDispatcherHarness(): Promise<DispatcherHarness> {
  await recreateTestDatabase();
  const app = await createIntegrationApp();
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  return {
    app,
    db: app.get(Database),
    dispatcher: app.get(CallDispatcherService),
    callService: app.get(CallService),
    sql: postgres(url, { max: 20, prepare: false }),
  };
}

export async function closeDispatcherHarness(harness: DispatcherHarness | undefined): Promise<void> {
  if (!harness) return;
  await harness.sql.end({ timeout: 2 });
  await harness.app.close();
}

export async function expireOwnershipLease(harness: DispatcherHarness, attemptId: string): Promise<Date> {
  const rows = await harness.sql<{ expires_at: string }[]>`
    SELECT expires_at::text AS expires_at
    FROM call_concurrency_leases
    WHERE attempt_id = ${attemptId}
  `;
  const expiresAt = rows[0]?.expires_at;
  if (!expiresAt) throw new Error("dispatcher ownership lease was not found");
  await harness.sql`
    SELECT pg_sleep(
      GREATEST(EXTRACT(EPOCH FROM (${expiresAt}::timestamptz - clock_timestamp())), 0) + 0.025
    )
  `;
  return new Date(expiresAt);
}

export async function createTenant(
  harness: DispatcherHarness,
  suffix: string,
  options: { assistantName?: string; phoneNumber?: string } = {},
): Promise<DispatcherTenant> {
  const signup = await harness.app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: {
      email: `phase1b21-${suffix}@example.com`,
      password: "correct-horse-battery-staple",
      organizationName: `Phase 1B.2.1 ${suffix}`,
    },
  });
  expect(signup.statusCode).toBe(201);
  const cookie = sessionCookie(signup.headers["set-cookie"]);
  const orgId = json<any>(signup).organization.id as string;

  const created = await harness.app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/assistants",
    headers: { cookie },
    payload: { name: options.assistantName ?? `dispatcher-${suffix}` },
  });
  expect(created.statusCode).toBe(201);
  const assistant = json<any>(created);
  const published = await harness.app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: `/dashboard/v1/assistants/${assistant.id}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string },
    payload: {},
  });
  expect(published.statusCode).toBe(200);

  const phoneNumberId = `pn_phase1b21_${suffix.replace(/[^A-Za-z0-9_]/g, "_")}`.slice(0, 96);
  await harness.db.db.insert(phoneNumbers).values({
    id: phoneNumberId,
    orgId,
    provider: "twilio",
    number: options.phoneNumber ?? "+14155552000",
    name: `Phase 1B.2.1 ${suffix}`,
  });

  return {
    cookie,
    orgId,
    assistantId: assistant.id as string,
    assistantEtag: published.headers.etag as string,
    phoneNumberId,
  };
}

export async function createWebCall(harness: DispatcherHarness, tenant: DispatcherTenant) {
  const response = await harness.app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/calls",
    headers: { cookie: tenant.cookie },
    payload: { transport: { type: "web" }, assistantId: tenant.assistantId },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

export async function createScheduledCall(
  harness: DispatcherHarness,
  tenant: DispatcherTenant,
  earliestAt: Date,
  latestAt: Date | undefined,
  options: { assistantVersion?: string; number?: string } = {},
) {
  const response = await harness.app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/calls",
    headers: { cookie: tenant.cookie },
    payload: {
      assistantId: tenant.assistantId,
      ...(options.assistantVersion ? { assistantVersion: options.assistantVersion } : {}),
      phoneNumberId: tenant.phoneNumberId,
      customer: { number: options.number ?? "+14155552001" },
      schedulePlan: {
        earliestAt: earliestAt.toISOString(),
        ...(latestAt ? { latestAt: latestAt.toISOString() } : {}),
      },
    },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

export async function createScheduledBatch(
  harness: DispatcherHarness,
  tenant: DispatcherTenant,
  earliestAt: Date,
  latestAt: Date,
  count: number,
) {
  if (!Number.isInteger(count) || count < 1 || count > 1000) throw new Error("count must be 1..1000");
  const customers = Array.from({ length: count }, (_, index) => ({
    number: `+1415${String(1_000_000 + index).padStart(7, "0")}`,
  }));
  const response = await harness.app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/calls",
    headers: { cookie: tenant.cookie },
    payload: {
      assistantId: tenant.assistantId,
      phoneNumberId: tenant.phoneNumberId,
      customers,
      schedulePlan: { earliestAt: earliestAt.toISOString(), latestAt: latestAt.toISOString() },
    },
  });
  expect(response.statusCode).toBe(201);
  const body = json<any[]>(response);
  expect(body).toHaveLength(count);
  return body;
}

export async function publishAssistantV2(harness: DispatcherHarness, tenant: DispatcherTenant) {
  const draft = await harness.app.getHttpAdapter().getInstance().inject({
    method: "PATCH",
    url: `/dashboard/v1/assistants/${tenant.assistantId}`,
    headers: { cookie: tenant.cookie, "if-match": tenant.assistantEtag },
    payload: { name: `dispatcher-${tenant.orgId}-v2` },
  });
  expect(draft.statusCode).toBe(200);
  const published = await harness.app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: `/dashboard/v1/assistants/${tenant.assistantId}/publish`,
    headers: { cookie: tenant.cookie, "if-match": draft.headers.etag as string },
    payload: {},
  });
  expect(published.statusCode).toBe(200);
  tenant.assistantEtag = published.headers.etag as string;
  return published;
}

export async function dispatchJobIdFor(harness: DispatcherHarness, callId: string): Promise<string> {
  const rows = await harness.sql<{ id: string }[]>`
    SELECT id FROM call_dispatch_jobs WHERE call_id = ${callId}
  `;
  expect(rows).toHaveLength(1);
  return rows[0]!.id;
}

export async function setConcurrencyLimit(harness: DispatcherHarness, orgId: string, limit: number): Promise<void> {
  await harness.sql`
    UPDATE organization_concurrency_limits SET concurrency_limit = ${limit}, updated_at = now() WHERE org_id = ${orgId}
  `;
}

export async function dispatcherState(harness: DispatcherHarness, callId: string) {
  const calls = await harness.sql<any[]>`SELECT * FROM calls WHERE id = ${callId}`;
  const jobs = await harness.sql<any[]>`SELECT * FROM call_dispatch_jobs WHERE call_id = ${callId}`;
  const attempts = await harness.sql<any[]>`SELECT * FROM call_dispatch_attempts WHERE call_id = ${callId} ORDER BY sequence`;
  const leases = await harness.sql<any[]>`SELECT * FROM call_concurrency_leases WHERE call_id = ${callId} ORDER BY created_at`;
  const resolutions = await harness.sql<any[]>`SELECT * FROM call_runtime_resolutions WHERE call_id = ${callId}`;
  const allocation = calls[0]
    ? await harness.sql<any[]>`SELECT * FROM organization_concurrency_limits WHERE org_id = ${calls[0].org_id}`
    : [];
  return { call: calls[0], job: jobs[0], attempts, leases, resolutions, allocation: allocation[0] };
}

/**
 * The database's own clock, which is the only one `CallService.create` consults.
 *
 * A scheduled Call must be created with `earliestAt` in the future, and the server compares it
 * against `databaseAuthorityNow(tx)` -- not the test process's clock. Deriving the window from
 * `Date.now()` therefore staked the test on two assumptions at once: that the two clocks agree,
 * and that the request arrives before the margin elapses. Under full-suite load the second one
 * failed, `create` correctly refused a Call whose window had already passed (422), and every
 * assertion after it collapsed.
 *
 * The window cannot be repaired after the fact: `calls.schedule_earliest_at` is immutable by
 * design (migrations/0011_calls_core.sql), because a Call's requested window is historical
 * truth. So the margin has to be right at creation, measured on the clock that judges it.
 */
export async function databaseNow(harness: DispatcherHarness): Promise<Date> {
  const [row] = await harness.sql<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  return row!.now;
}

export async function setJobEligibility(harness: DispatcherHarness, callId: string, at: Date): Promise<void> {
  await harness.sql`
    UPDATE call_dispatch_jobs SET next_eligible_at = ${at.toISOString()}, updated_at = now() WHERE call_id = ${callId}
  `;
}

export async function endCallViaService(harness: DispatcherHarness, tenant: DispatcherTenant, callId: string, now: Date) {
  return harness.callService.transition(tenant.orgId, callId, "ended", {
    actorType: "system",
    reason: "phase1b21.test.end",
    endedReason: "test_ended",
  });
}

export async function currentFairnessTurn(harness: DispatcherHarness, orgId: string): Promise<number> {
  const rows = await harness.sql<{ last_dispatch_turn: string }[]>`
    SELECT last_dispatch_turn::text FROM organization_concurrency_limits WHERE org_id = ${orgId}
  `;
  expect(rows).toHaveLength(1);
  return Number(rows[0]!.last_dispatch_turn);
}

export async function allocationUsage(harness: DispatcherHarness, orgId: string) {
  const rows = await harness.sql<{ concurrency_limit: number; active_lease_count: number; actual: number }[]>`
    SELECT l.concurrency_limit,
           l.active_lease_count,
           (SELECT count(*)::int FROM call_concurrency_leases lease WHERE lease.org_id = l.org_id AND lease.released_at IS NULL) AS actual
    FROM organization_concurrency_limits l
    WHERE l.org_id = ${orgId}
  `;
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

export async function assertNoPlaintextLeaseToken(harness: DispatcherHarness, token: string): Promise<void> {
  const rows = await harness.sql<{ corpus: string }[]>`
    SELECT concat_ws('|',
      coalesce((SELECT string_agg(row_to_json(a)::text, '|') FROM call_dispatch_attempts a), ''),
      coalesce((SELECT string_agg(row_to_json(l)::text, '|') FROM call_concurrency_leases l), ''),
      coalesce((SELECT string_agg(row_to_json(r)::text, '|') FROM call_runtime_resolutions r), ''),
      coalesce((SELECT string_agg(row_to_json(ae)::text, '|') FROM audit_events ae), ''),
      coalesce((SELECT string_agg(row_to_json(oe)::text, '|') FROM outbox_events oe), '')
    ) AS corpus
  `;
  expect(rows[0]!.corpus).not.toContain(token);
}

export async function readJob(harness: DispatcherHarness, callId: string) {
  const rows = await harness.sql<any[]>`SELECT * FROM call_dispatch_jobs WHERE call_id = ${callId}`;
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

export async function waitUntilDatabaseTime(harness: DispatcherHarness, timestamp: string | Date): Promise<void> {
  const iso = timestamp instanceof Date ? timestamp.toISOString() : timestamp;
  await harness.sql`
    SELECT pg_sleep(
      GREATEST(EXTRACT(EPOCH FROM (${iso}::timestamptz - clock_timestamp())), 0) + 0.025
    )
  `;
}

export async function setPendingJobAttemptBudget(harness: DispatcherHarness, callId: string, maxAttempts: number): Promise<void> {
  try {
    await harness.sql.unsafe("ALTER TABLE call_dispatch_jobs DISABLE TRIGGER call_dispatch_jobs_identity_trigger");
    await harness.sql`
      UPDATE call_dispatch_jobs
      SET max_attempts = ${maxAttempts}, updated_at = clock_timestamp()
      WHERE call_id = ${callId} AND state = 'pending' AND attempt_count = 0
    `;
  } finally {
    await harness.sql.unsafe("ALTER TABLE call_dispatch_jobs ENABLE TRIGGER call_dispatch_jobs_identity_trigger");
  }
}

export async function readCall(harness: DispatcherHarness, callId: string) {
  const [row] = await harness.db.db.select().from((await import("../../src/common/db/schema.js")).calls).where(eq((await import("../../src/common/db/schema.js")).calls.id, callId)).limit(1);
  return row;
}
