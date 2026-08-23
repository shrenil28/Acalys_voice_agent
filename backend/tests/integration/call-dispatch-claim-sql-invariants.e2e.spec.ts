import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { assistantVersions, callDispatchJobs, calls, phoneNumbers } from "../../src/common/db/schema.js";
import { sha256Hex } from "../../src/common/security/hashing.js";
import { newId } from "../../src/common/security/ids.js";
import { CallDispatcherService } from "../../src/modules/calls/call-dispatcher.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

async function signup(app: NestFastifyApplication, email: string, organizationName: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

async function createAssistant(app: NestFastifyApplication, cookie: string, name: string) {
  const created = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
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

async function createWeb(app: NestFastifyApplication, cookie: string, assistantId: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/calls", headers: { cookie }, payload: { transport: { type: "web" }, assistantId },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

async function createScheduled(app: NestFastifyApplication, cookie: string, assistantId: string, phoneNumberId: string, number: string, earliest: Date) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/calls", headers: { cookie }, payload: {
      assistantId,
      phoneNumberId,
      customer: { number },
      schedulePlan: { earliestAt: earliest.toISOString(), latestAt: new Date(earliest.getTime() + 60_000).toISOString() },
    },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

async function jobFor(db: Database, callId: string) {
  const [job] = await db.db.select().from(callDispatchJobs).where(eq(callDispatchJobs.callId, callId)).limit(1);
  expect(job).toBeTruthy();
  return job!;
}

async function cancelOpen(dispatcher: CallDispatcherService, db: Database, orgId: string, callId: string) {
  const [call] = await db.db.select({ status: calls.status }).from(calls).where(eq(calls.id, callId)).limit(1);
  if (call && call.status !== "ended") await dispatcher.cancelCall(orgId, callId, { actorType: "system", reason: "test.cleanup" });
}

describe.sequential("Phase 1B.2.1 adversarial dispatcher SQL invariants", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let dispatcher: CallDispatcherService;
  let localCookie = "";
  let localOrgId = "";
  let localAssistantId = "";
  let foreignOrgId = "";
  let foreignAssistantId = "";
  const phoneNumberId = "pn_dispatch_sql_invariants";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    dispatcher = app.get(CallDispatcherService);

    const local = await signup(app, "dispatch-sql-local@example.com", "Dispatch SQL Local");
    localCookie = local.cookie;
    localOrgId = local.body.organization.id;
    localAssistantId = (await createAssistant(app, local.cookie, "Local SQL assistant")).id;

    const foreign = await signup(app, "dispatch-sql-foreign@example.com", "Dispatch SQL Foreign");
    foreignOrgId = foreign.body.organization.id;
    foreignAssistantId = (await createAssistant(app, foreign.cookie, "Foreign SQL assistant")).id;

    await db.db.insert(phoneNumbers).values({
      id: phoneNumberId, orgId: localOrgId, provider: "test", number: "+14155557000", name: "SQL invariant number",
    });
  });

  afterAll(async () => { await app?.close(); });

  it("rejects cross-org job/call identity and direct provider-idempotency mutation", async () => {
    const localCall = await createWeb(app, localCookie, localAssistantId);
    const foreignOwner = await signup(app, "dispatch-sql-foreign-call@example.com", "Dispatch SQL Foreign Call");
    const foreignAssistant = await createAssistant(app, foreignOwner.cookie, "Foreign call assistant");
    const foreignCall = await createWeb(app, foreignOwner.cookie, foreignAssistant.id);

    await expect(db.client`
      INSERT INTO call_dispatch_jobs (
        id, org_id, call_id, state, next_eligible_at, attempt_count, max_attempts,
        provider_idempotency_key, created_at, updated_at
      ) VALUES (
        ${newId("callDispatchJob")}, ${localOrgId}, ${foreignCall.id}, 'pending', now(), 0, 8,
        ${`tampered-cross-org-${foreignCall.id}`}, now(), now()
      )
    `).rejects.toMatchObject({ code: "23514" });

    const job = await jobFor(db, localCall.id);
    await expect(db.client`
      UPDATE call_dispatch_jobs SET provider_idempotency_key = 'mutated-provider-idempotency', updated_at = now()
      WHERE id = ${job.id}
    `).rejects.toMatchObject({ code: "23514" });
    expect((await jobFor(db, localCall.id)).providerIdempotencyKey).toBe(job.providerIdempotencyKey);

    await cancelOpen(dispatcher, db, localOrgId, localCall.id);
    await cancelOpen(dispatcher, db, foreignOwner.body.organization.id, foreignCall.id);
  });

  it("rejects leased job/attempt shapes that do not establish matching ownership atomically", async () => {
    const noAttempt = await createWeb(app, localCookie, localAssistantId);
    const noAttemptJob = await jobFor(db, noAttempt.id);
    await expect(db.client.begin(async (tx) => {
      await tx`
        UPDATE call_dispatch_jobs SET state = 'leased', leased_at = now(), updated_at = now()
        WHERE id = ${noAttemptJob.id}
      `;
    })).rejects.toMatchObject({ code: "23514" });
    expect((await jobFor(db, noAttempt.id)).state).toBe("pending");

    const unattachedAttemptCall = await createWeb(app, localCookie, localAssistantId);
    const unattachedJob = await jobFor(db, unattachedAttemptCall.id);
    const now = new Date(Date.now() + 1_000);
    const nowSql = now.toISOString();
    const expiresAtSql = new Date(now.getTime() + 30_000).toISOString();
    await expect(db.client.begin(async (tx) => {
      await tx`
        INSERT INTO call_dispatch_attempts (
          id, org_id, job_id, call_id, sequence, state, worker_id, lease_token_hash,
          lease_started_at, lease_expires_at, created_at, updated_at
        ) VALUES (
          ${newId("callDispatchAttempt")}, ${localOrgId}, ${unattachedJob.id}, ${unattachedAttemptCall.id}, 1,
          'leased', 'sql-unattached', ${sha256Hex("sql-unattached")}, ${nowSql}, ${expiresAtSql}, ${nowSql}, ${nowSql}
        )
      `;
    })).rejects.toMatchObject({ code: "23514" });
    expect((await jobFor(db, unattachedAttemptCall.id)).attemptCount).toBe(0);

    await cancelOpen(dispatcher, db, localOrgId, noAttempt.id);
    await cancelOpen(dispatcher, db, localOrgId, unattachedAttemptCall.id);
  });

  it("rejects skipped attempt sequence, attempt-count decrement and duplicate active ownership", async () => {
    const pending = await createWeb(app, localCookie, localAssistantId);
    const pendingJob = await jobFor(db, pending.id);
    const now = new Date(Date.now() + 2_000);
    const nowSql = now.toISOString();
    const expiresAtSql = new Date(now.getTime() + 60_000).toISOString();
    await expect(db.client`
      INSERT INTO call_dispatch_attempts (
        id, org_id, job_id, call_id, sequence, state, worker_id,
        failure_code, failure_message, completed_at, created_at, updated_at
      ) VALUES (
        ${newId("callDispatchAttempt")}, ${localOrgId}, ${pendingJob.id}, ${pending.id}, 2,
        'dead_letter', 'sql-skipped', 'bad', 'bad', ${nowSql}, ${nowSql}, ${nowSql}
      )
    `).rejects.toMatchObject({ code: "23514" });

    const claimed = await dispatcher.claimNext("worker-direct-sql-claimed", { now, leaseMs: 60_000 });
    expect(claimed?.callId).toBe(pending.id);
    await expect(db.client`
      UPDATE call_dispatch_jobs SET attempt_count = 0, updated_at = now() WHERE id = ${claimed!.jobId}
    `).rejects.toMatchObject({ code: "23514" });

    await expect(db.client.begin(async (tx) => {
      const secondAttempt = newId("callDispatchAttempt");
      const tokenHash = sha256Hex("sql-duplicate-active");
      await tx`
        INSERT INTO call_dispatch_attempts (
          id, org_id, job_id, call_id, sequence, state, worker_id, lease_token_hash,
          lease_started_at, lease_expires_at, created_at, updated_at
        ) VALUES (
          ${secondAttempt}, ${localOrgId}, ${claimed!.jobId}, ${claimed!.callId}, 2,
          'leased', 'sql-duplicate-active', ${tokenHash}, ${nowSql}, ${expiresAtSql}, ${nowSql}, ${nowSql}
        )
      `;
      await tx`
        UPDATE call_dispatch_jobs SET attempt_count = 2, active_attempt_id = ${secondAttempt}, updated_at = ${nowSql}
        WHERE id = ${claimed!.jobId}
      `;
      await tx`
        INSERT INTO call_concurrency_leases (
          id, org_id, job_id, attempt_id, call_id, worker_id, lease_token_hash,
          acquired_at, expires_at, last_heartbeat_at, created_at, updated_at
        ) VALUES (
          ${newId("callConcurrencyLease")}, ${localOrgId}, ${claimed!.jobId}, ${secondAttempt}, ${claimed!.callId},
          'sql-duplicate-active', ${tokenHash}, ${nowSql}, ${expiresAtSql}, ${nowSql}, ${nowSql}, ${nowSql}
        )
      `;
    })).rejects.toMatchObject({ code: "23505" });

    await cancelOpen(dispatcher, db, localOrgId, pending.id);
  });

  it("rejects a cross-org runtime snapshot and scheduled nextEligibleAt tampering", async () => {
    const earliest = new Date(Date.now() + 30 * 60_000);
    const scheduled = await createScheduled(app, localCookie, localAssistantId, phoneNumberId, "+14155557001", earliest);
    const job = await jobFor(db, scheduled.id);
    const [foreignVersion] = await db.db.select().from(assistantVersions)
      .where(eq(assistantVersions.assistantId, foreignAssistantId)).limit(1);
    expect(foreignVersion).toBeTruthy();

    await expect(db.client`
      INSERT INTO call_runtime_resolutions (
        id, org_id, call_id, assistant_id, assistant_version_id, assistant_version_label,
        selected_by, tool_versions, warnings, resolved_at, created_at
      ) VALUES (
        ${newId("callRuntimeResolution")}, ${localOrgId}, ${scheduled.id}, ${foreignAssistantId},
        ${foreignVersion!.id}, ${foreignVersion!.label}, 'current', '[]'::jsonb, '[]'::jsonb, now(), now()
      )
    `).rejects.toMatchObject({ code: "23514" });

    await expect(db.client`
      UPDATE call_dispatch_jobs SET next_eligible_at = ${new Date(earliest.getTime() - 1).toISOString()}, updated_at = now()
      WHERE id = ${job.id}
    `).rejects.toMatchObject({ code: "23514" });
    expect((await jobFor(db, scheduled.id)).nextEligibleAt.toISOString()).toBe(earliest.toISOString());
    await cancelOpen(dispatcher, db, localOrgId, scheduled.id);
  });

  it("keeps generic transport idempotency stable per Call and distinct across Calls", async () => {
    const x = await createWeb(app, localCookie, localAssistantId);
    const y = await createWeb(app, localCookie, localAssistantId);
    const now = new Date(Date.now() + 3_000);
    const first = await dispatcher.claimNext("worker-idem-x-1", { now, leaseMs: 5_000 });
    expect(first?.callId).toBe(x.id);
    const failed = await dispatcher.reportFailure(
      localOrgId,
      first!.jobId,
      first!.leaseToken,
      { code: "retry", retryable: true },
      new Date(now.getTime() + 1),
    );
    expect(failed.state).toBe("retry_wait");
    const second = await dispatcher.claimNext("worker-idem-x-2", {
      now: new Date(failed.nextEligibleAt!), leaseMs: 5_000,
    });
    expect(second?.callId).toBe(x.id);
    expect(second?.providerIdempotencyKey).toBe(first?.providerIdempotencyKey);

    await cancelOpen(dispatcher, db, localOrgId, x.id);
    const yClaim = await dispatcher.claimNext("worker-idem-y", { now: new Date(Date.now() + 4_000) });
    expect(yClaim?.callId).toBe(y.id);
    expect(yClaim?.providerIdempotencyKey).not.toBe(first?.providerIdempotencyKey);
    await cancelOpen(dispatcher, db, localOrgId, y.id);
  });

  it("does not let an attacker fabricate an inbound dispatch job", async () => {
    const inboundId = "call_sql_inbound_invariant";
    await db.client.begin(async (tx) => {
      await tx`
        INSERT INTO calls (
          id, org_id, created_by_actor_type, type, status, assistant_id, target_kind,
          customer, assistant_overrides, cost_micros, created_at, updated_at
        ) VALUES (
          ${inboundId}, ${localOrgId}, 'system', 'inboundPhoneCall', 'scheduled', ${localAssistantId}, 'assistant',
          '{"number":"+14155557002"}'::jsonb, '{}'::jsonb, 0, now(), now()
        )
      `;
      await tx`
        INSERT INTO call_state_transitions (
          id, org_id, call_id, sequence, from_status, to_status, reason, actor_type, created_at
        ) VALUES (
          'callst_sql_inbound_invariant', ${localOrgId}, ${inboundId}, 1, NULL, 'scheduled',
          'test.fixture', 'system', now()
        )
      `;
    });
    await expect(db.client`
      INSERT INTO call_dispatch_jobs (
        id, org_id, call_id, state, next_eligible_at, attempt_count, max_attempts,
        provider_idempotency_key, created_at, updated_at
      ) VALUES (
        ${newId("callDispatchJob")}, ${localOrgId}, ${inboundId}, 'pending', now(), 0, 8,
        'generic-transport-inbound-forbidden', now(), now()
      )
    `).rejects.toMatchObject({ code: "23514" });
    await db.client`DELETE FROM calls WHERE id = ${inboundId}`;
  });
});
