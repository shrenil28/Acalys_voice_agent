import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  assistants,
  auditEvents,
  callConcurrencyLeases,
  callDispatchAttempts,
  callDispatchJobs,
  callRuntimeResolutions,
  calls,
  organizationConcurrencyLimits,
  outboxEvents,
  phoneNumbers,
} from "../../src/common/db/schema.js";
import { sha256Hex } from "../../src/common/security/hashing.js";
import { newId } from "../../src/common/security/ids.js";
import { CallDispatcherService } from "../../src/modules/calls/call-dispatcher.service.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

async function signup(app: NestFastifyApplication, email: string, organizationName: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/auth/signup", payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

async function createAssistant(app: NestFastifyApplication, cookie: string, name: string) {
  const created = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name } });
  expect(created.statusCode).toBe(201);
  const assistant = json<any>(created);
  const published = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`, headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);
  return { assistant, published };
}

async function publishV2(app: NestFastifyApplication, cookie: string, assistantId: string, etag: string) {
  const draft = await app.getHttpAdapter().getInstance().inject({
    method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie, "if-match": etag }, payload: { name: "Dispatcher assistant v2" },
  });
  expect(draft.statusCode).toBe(200);
  const published = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`, headers: { cookie, "if-match": draft.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);
  expect(json<any>(published).version.label).toBe("v2");
  return published;
}

async function createWeb(app: NestFastifyApplication, cookie: string, assistantId: string) {
  const response = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/calls", headers: { cookie }, payload: { transport: { type: "web" }, assistantId } });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

async function createScheduled(app: NestFastifyApplication, cookie: string, assistantId: string, phoneNumberId: string, number: string, earliestAt: Date, assistantVersion?: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/calls", headers: { cookie }, payload: {
      assistantId,
      ...(assistantVersion ? { assistantVersion } : {}),
      phoneNumberId,
      customer: { number },
      schedulePlan: { earliestAt: earliestAt.toISOString(), latestAt: new Date(earliestAt.getTime() + 60 * 60_000).toISOString() },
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

async function waitUntilDatabaseTime(db: Database, timestamp: string | Date): Promise<void> {
  const iso = timestamp instanceof Date ? timestamp.toISOString() : timestamp;
  await db.client`
    SELECT pg_sleep(
      GREATEST(EXTRACT(EPOCH FROM (${iso}::timestamptz - clock_timestamp())), 0) + 0.025
    )
  `;
}

async function rebaseScheduledWindows(
  db: Database,
  callIds: string[],
  earliestOffsetMs = -5_000,
  latestOffsetMs = 60 * 60_000,
): Promise<void> {
  const rows = await db.client<{ now: string }[]>`SELECT clock_timestamp()::text AS now`;
  const authorityNowRaw = rows[0]?.now;
  if (!authorityNowRaw) throw new Error("database clock was not available");
  const authorityNow = new Date(authorityNowRaw);
  const earliest = new Date(authorityNow.getTime() + earliestOffsetMs);
  const latest = new Date(authorityNow.getTime() + latestOffsetMs);

  try {
    await db.client.unsafe("ALTER TABLE calls DISABLE TRIGGER calls_identity_and_status_trigger");
    for (const callId of callIds) {
      await db.client`
        UPDATE calls
        SET schedule_earliest_at = ${earliest.toISOString()},
            schedule_latest_at = ${latest.toISOString()},
            updated_at = clock_timestamp()
        WHERE id = ${callId} AND status = 'scheduled'
      `;
    }
  } finally {
    await db.client.unsafe("ALTER TABLE calls ENABLE TRIGGER calls_identity_and_status_trigger");
  }

  for (const callId of callIds) {
    await db.client`
      UPDATE call_dispatch_jobs
      SET next_eligible_at = ${earliest.toISOString()}, updated_at = clock_timestamp()
      WHERE call_id = ${callId} AND state = 'pending'
    `;
  }
}

async function setPendingJobAttemptBudget(db: Database, callId: string, maxAttempts: number): Promise<void> {
  try {
    await db.client.unsafe("ALTER TABLE call_dispatch_jobs DISABLE TRIGGER call_dispatch_jobs_identity_trigger");
    await db.client`
      UPDATE call_dispatch_jobs
      SET max_attempts = ${maxAttempts}, updated_at = clock_timestamp()
      WHERE call_id = ${callId} AND state = 'pending' AND attempt_count = 0
    `;
  } finally {
    await db.client.unsafe("ALTER TABLE call_dispatch_jobs ENABLE TRIGGER call_dispatch_jobs_identity_trigger");
  }
}

async function expireOwnershipLease(db: Database, attemptId: string): Promise<Date> {
  const rows = await db.client<{ expires_at: string }[]>`
    SELECT expires_at::text AS expires_at
    FROM call_concurrency_leases
    WHERE attempt_id = ${attemptId}
  `;
  const expiresAt = rows[0]?.expires_at;
  if (!expiresAt) throw new Error("dispatcher ownership lease was not found");
  await db.client`
    SELECT pg_sleep(
      GREATEST(EXTRACT(EPOCH FROM (${expiresAt}::timestamptz - clock_timestamp())), 0) + 0.025
    )
  `;
  return new Date(expiresAt);
}

describe.sequential("durable Call dispatcher", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let dispatcher: CallDispatcherService;
  let callService: CallService;
  let cookie = "";
  let orgId = "";
  let assistantId = "";
  let assistantPublishEtag = "";
  const phoneNumberId = "pn_dispatch_owned";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    dispatcher = app.get(CallDispatcherService);
    callService = app.get(CallService);
    const owner = await signup(app, "dispatcher-owner@example.com", "Dispatcher Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    const assistant = await createAssistant(app, cookie, "Dispatcher assistant v1");
    assistantId = assistant.assistant.id;
    assistantPublishEtag = assistant.published.headers.etag as string;
    await db.db.insert(phoneNumbers).values({ id: phoneNumberId, orgId, provider: "twilio", number: "+14155552000", name: "Dispatcher number" });
  });

  afterAll(async () => { await app?.close(); });

  it("claims an eligible job with durable capacity and enforces organization saturation", async () => {
    await db.db.update(organizationConcurrencyLimits).set({ concurrencyLimit: 1 }).where(eq(organizationConcurrencyLimits.orgId, orgId));
    const first = await createWeb(app, cookie, assistantId);
    const second = await createWeb(app, cookie, assistantId);
    const now = new Date(Date.now() + 1000);

    const claim = await dispatcher.claimNext("worker-capacity", { now, leaseMs: 30_000 });
    expect(claim).toBeTruthy();
    const [lease] = await db.db.select().from(callConcurrencyLeases).where(and(eq(callConcurrencyLeases.jobId, claim!.jobId), isNull(callConcurrencyLeases.releasedAt))).limit(1);
    expect(lease).toMatchObject({ orgId, callId: claim!.callId, attemptId: claim!.attemptId });
    expect([first.id, second.id]).toContain(claim!.callId);

    expect(await dispatcher.claimNext("worker-capacity-2", { now: new Date(now.getTime() + 1) })).toBeNull();
    await dispatcher.cancelCall(orgId, claim!.callId, { actorType: "system", reason: "test.capacity_release" }, new Date(now.getTime() + 2));
    const replacement = await dispatcher.claimNext("worker-capacity-2", { now: new Date(now.getTime() + 3) });
    expect(replacement).toBeTruthy();
    expect(replacement!.callId).not.toBe(claim!.callId);
    await dispatcher.cancelCall(orgId, replacement!.callId, { actorType: "system" }, new Date(now.getTime() + 4));
  });

  it("resolves scheduled current at execution eligibility while preserving an explicit Assistant pin", async () => {
    await db.db.update(organizationConcurrencyLimits).set({ concurrencyLimit: 10 }).where(eq(organizationConcurrencyLimits.orgId, orgId));
    const earliest = new Date(Date.now() + 60 * 60_000);
    const currentCall = await createScheduled(app, cookie, assistantId, phoneNumberId, "+14155552011", earliest);
    const pinnedCall = await createScheduled(app, cookie, assistantId, phoneNumberId, "+14155552012", earliest, "v1");
    expect(currentCall.resolvedAssistantVersionId).toBeUndefined();
    expect(pinnedCall.resolvedAssistantVersionId).toBeUndefined();
    const beforeAdmission = await db.db.select().from(calls).where(eq(calls.id, currentCall.id)).limit(1);
    expect(beforeAdmission[0]?.telephonySnapshotVersion).toBeNull();

    await publishV2(app, cookie, assistantId, assistantPublishEtag);
    await rebaseScheduledWindows(db, [currentCall.id, pinnedCall.id]);
    const first = await dispatcher.claimNext("worker-scheduled-a", { now: new Date(0) });
    const second = await dispatcher.claimNext("worker-scheduled-b", { now: new Date(0) });
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    const byCall = new Map([[first!.callId, first!], [second!.callId, second!]]);
    expect(byCall.get(currentCall.id)?.runtime.assistantVersion).toBe("v2");
    expect(byCall.get(pinnedCall.id)?.runtime.assistantVersion).toBe("v1");

    const resolutions = await db.db.select().from(callRuntimeResolutions).where(eq(callRuntimeResolutions.orgId, orgId));
    expect(resolutions.find((row) => row.callId === currentCall.id)?.assistantVersionLabel).toBe("v2");
    expect(resolutions.find((row) => row.callId === pinnedCall.id)?.assistantVersionLabel).toBe("v1");
    const admitted = await db.db.select().from(calls).where(eq(calls.id, currentCall.id)).limit(1);
    expect(admitted[0]).toMatchObject({
      status: "queued",
      telephonySnapshotVersion: 1,
      telephonyProvider: "twilio",
      telephonyCredentialSource: "legacy_phone_number",
      callerNumber: "+14155552000",
    });
    await dispatcher.cancelCall(orgId, currentCall.id, { actorType: "system" });
    await dispatcher.cancelCall(orgId, pinnedCall.id, { actorType: "system" });
  });

  it("heartbeats only the exact unexpired token and never shortens a lease", async () => {
    const call = await createWeb(app, cookie, assistantId);
    const now = new Date();
    const claim = await dispatcher.claimNext("worker-heartbeat", { now, leaseMs: 2_000 });
    expect(claim?.callId).toBe(call.id);

    await expect(dispatcher.heartbeat(orgId, claim!.jobId, "wrong-token", 2_000, new Date(now.getTime() + 1000)))
      .rejects.toMatchObject({ code: "DISPATCH_LEASE_NOT_OWNED" });
    const unchanged = await dispatcher.heartbeat(orgId, claim!.jobId, claim!.leaseToken, 1_000, new Date(now.getTime() + 1000));
    expect(Date.parse(unchanged.leaseExpiresAt)).toBe(Date.parse(claim!.leaseExpiresAt));
    const extended = await dispatcher.heartbeat(orgId, claim!.jobId, claim!.leaseToken, 2_500, new Date(now.getTime() + 2000));
    expect(Date.parse(extended.leaseExpiresAt)).toBeGreaterThan(Date.parse(claim!.leaseExpiresAt));
    const [attemptAfterHeartbeat] = await db.db.select().from(callDispatchAttempts).where(eq(callDispatchAttempts.id, claim!.attemptId)).limit(1);
    expect(attemptAfterHeartbeat?.leaseExpiresAt?.toISOString()).toBe(extended.leaseExpiresAt);
    await expect(db.db.update(callDispatchAttempts).set({ leaseExpiresAt: new Date(Date.parse(claim!.leaseExpiresAt) - 1) }).where(eq(callDispatchAttempts.id, claim!.attemptId)))
      .rejects.toThrow();
    const expiredAt = await expireOwnershipLease(db, claim!.attemptId);
    await expect(dispatcher.heartbeat(orgId, claim!.jobId, claim!.leaseToken, 30_000, new Date(expiredAt.getTime() - 60_000)))
      .rejects.toMatchObject({ code: "DISPATCH_LEASE_EXPIRED" });
    const recoveredAt = new Date(expiredAt.getTime() + 1);
    await dispatcher.recoverExpired({ now: recoveredAt });
    await dispatcher.cancelCall(orgId, call.id, { actorType: "system", reason: "test.heartbeat_cleanup" }, new Date(recoveredAt.getTime() + 1));
  });

  it("acknowledges at-least-once with the same valid token but rejects wrong/stale ownership and conflicting provider ids", async () => {
    const call = await createWeb(app, cookie, assistantId);
    const now = new Date();
    const claim = await dispatcher.claimNext("worker-ack", { now, leaseMs: 1_500 });
    expect(claim?.callId).toBe(call.id);
    await expect(dispatcher.acknowledgeDispatched(orgId, claim!.jobId, "wrong-token", "provider-1", now)).rejects.toMatchObject({ code: "DISPATCH_LEASE_NOT_OWNED" });

    const first = await dispatcher.acknowledgeDispatched(orgId, claim!.jobId, claim!.leaseToken, "provider-1", new Date(now.getTime() + 1));
    const duplicate = await dispatcher.acknowledgeDispatched(orgId, claim!.jobId, claim!.leaseToken, "provider-1", new Date(now.getTime() + 2));
    expect(first).toEqual(duplicate);
    await expect(dispatcher.acknowledgeDispatched(orgId, claim!.jobId, claim!.leaseToken, "provider-2", new Date(now.getTime() + 3)))
      .rejects.toMatchObject({ code: "DISPATCH_ACK_CONFLICT" });
    const expiredAt = await expireOwnershipLease(db, claim!.attemptId);
    await expect(dispatcher.acknowledgeDispatched(orgId, claim!.jobId, claim!.leaseToken, "provider-1", new Date(expiredAt.getTime() - 60_000)))
      .rejects.toMatchObject({ code: "DISPATCH_LEASE_EXPIRED" });
    const recoveredAt = new Date(expiredAt.getTime() + 1);
    await dispatcher.recoverExpired({ now: recoveredAt });
    await dispatcher.cancelCall(orgId, call.id, { actorType: "system", reason: "test.ack_cleanup" }, new Date(recoveredAt.getTime() + 1));
  });

  it("retries provider failures with durable backoff, stable provider idempotency and crash attempt budgeting", async () => {
    const call = await createWeb(app, cookie, assistantId);
    const first = await dispatcher.claimNext("worker-retry-1", { now: new Date(0), leaseMs: 5_000 });
    expect(first?.callId).toBe(call.id);
    const failure = await dispatcher.reportFailure(orgId, first!.jobId, first!.leaseToken, { code: "provider_timeout", message: "Bearer secret-token", retryable: true }, new Date(0));
    expect(failure.state).toBe("retry_wait");
    const dispatchEvents = await db.db.select().from(outboxEvents).where(and(eq(outboxEvents.orgId, orgId), eq(outboxEvents.aggregateId, call.id)));
    const callAudits = await db.db.select().from(auditEvents).where(and(eq(auditEvents.orgId, orgId), eq(auditEvents.resourceId, call.id)));
    expect(JSON.stringify(dispatchEvents)).not.toContain("secret-token");
    expect(JSON.stringify(callAudits)).not.toContain("secret-token");
    expect(await dispatcher.claimNext("worker-too-early", { now: new Date(Date.parse(failure.nextEligibleAt!) + 60_000) })).toBeNull();

    await waitUntilDatabaseTime(db, failure.nextEligibleAt!);
    const second = await dispatcher.claimNext("worker-retry-2", { now: new Date(0), leaseMs: 1_000 });
    expect(second).toBeTruthy();
    expect(second!.attempt).toBe(2);
    expect(second!.providerIdempotencyKey).toBe(first!.providerIdempotencyKey);

    const recoveryAt = await expireOwnershipLease(db, second!.attemptId);
    const recovered = await dispatcher.recoverExpired({ now: new Date(recoveryAt.getTime() - 60_000) });
    expect(recovered.recovered).toBeGreaterThanOrEqual(1);
    const recoveredJob = await jobFor(db, call.id);
    await waitUntilDatabaseTime(db, recoveredJob.nextEligibleAt);
    const third = await dispatcher.claimNext("worker-retry-3", { now: new Date(0), leaseMs: 5_000 });
    expect(third?.attempt).toBe(3);
    expect(third?.providerIdempotencyKey).toBe(first!.providerIdempotencyKey);
    await dispatcher.cancelCall(orgId, call.id, { actorType: "system" });

    const attempts = await db.db.select().from(callDispatchAttempts).where(eq(callDispatchAttempts.jobId, first!.jobId)).orderBy(callDispatchAttempts.sequence);
    expect(attempts.map((attempt) => attempt.sequence)).toEqual([1, 2, 3]);
    expect(attempts[0]?.failureMessage).not.toContain("secret-token");
  });

  it("consumes the attempt budget across repeated failures and dead-letters deterministically", async () => {
    const call = await createWeb(app, cookie, assistantId);
    await setPendingJobAttemptBudget(db, call.id, 3);
    let finalState = "";
    for (let expectedAttempt = 1; expectedAttempt <= 3; expectedAttempt += 1) {
      const claim = await dispatcher.claimNext(`worker-budget-${expectedAttempt}`, { now: new Date(0), leaseMs: 10_000 });
      expect(claim?.callId).toBe(call.id);
      expect(claim?.attempt).toBe(expectedAttempt);
      const result = await dispatcher.reportFailure(orgId, claim!.jobId, claim!.leaseToken, { code: "retryable_failure", retryable: true }, new Date(0));
      finalState = result.state;
      if (result.state === "retry_wait") await waitUntilDatabaseTime(db, result.nextEligibleAt!);
    }
    expect(finalState).toBe("dead_letter");
    const [storedCall] = await db.db.select().from(calls).where(eq(calls.id, call.id)).limit(1);
    const job = await jobFor(db, call.id);
    expect(storedCall?.status).toBe("ended");
    expect(job.state).toBe("dead_letter");
    expect(job.attemptCount).toBe(3);
    expect(job.maxAttempts).toBe(3);
  });

  it("cancellation wins against late worker responses and ordinary Call end releases capacity exactly once", async () => {
    const cancelledCall = await createWeb(app, cookie, assistantId);
    const now = new Date(Date.now() + 1000);
    const claim = await dispatcher.claimNext("worker-cancel", { now, leaseMs: 30_000 });
    expect(claim?.callId).toBe(cancelledCall.id);
    await dispatcher.cancelCall(orgId, cancelledCall.id, { actorType: "user", actorId: "usr_cancel" }, new Date(now.getTime() + 1));
    await expect(dispatcher.acknowledgeDispatched(orgId, claim!.jobId, claim!.leaseToken, "late-provider", new Date(now.getTime() + 2)))
      .rejects.toMatchObject({ code: "DISPATCH_LEASE_STALE" });

    const endedCall = await createWeb(app, cookie, assistantId);
    const endedClaim = await dispatcher.claimNext("worker-end", { now: new Date(now.getTime() + 3), leaseMs: 30_000 });
    expect(endedClaim?.callId).toBe(endedCall.id);
    await callService.transition(orgId, endedCall.id, "ended", { actorType: "worker", actorId: "worker-end", endedReason: "completed" });
    await callService.transition(orgId, endedCall.id, "ended", { actorType: "worker", actorId: "worker-end", endedReason: "completed" });
    const active = await db.db.select().from(callConcurrencyLeases).where(and(eq(callConcurrencyLeases.jobId, endedClaim!.jobId), isNull(callConcurrencyLeases.releasedAt)));
    const job = await jobFor(db, endedCall.id);
    expect(active).toHaveLength(0);
    expect(job.state).toBe("completed");
  });

  it("is tenant-fair when one organization is saturated", async () => {
    const other = await signup(app, "dispatcher-other@example.com", "Dispatcher Other Org");
    const otherAssistant = await createAssistant(app, other.cookie, "Other dispatcher assistant");
    // Request A then B to yield. The DB trigger ignores caller-supplied authority values and
    // assigns sequence turns, making A the older candidate without relying on wall clocks.
    await db.db.update(organizationConcurrencyLimits).set({
      concurrencyLimit: 1,
      lastDispatchTurn: sql`${organizationConcurrencyLimits.lastDispatchTurn} + 1`,
    }).where(eq(organizationConcurrencyLimits.orgId, orgId));
    await db.db.update(organizationConcurrencyLimits).set({
      concurrencyLimit: 1,
      lastDispatchTurn: sql`${organizationConcurrencyLimits.lastDispatchTurn} + 1`,
    }).where(eq(organizationConcurrencyLimits.orgId, other.body.organization.id));

    const a1 = await createWeb(app, cookie, assistantId);
    const a2 = await createWeb(app, cookie, assistantId);
    const b1 = await createWeb(app, other.cookie, otherAssistant.assistant.id);
    const now = new Date(Date.now() + 1000);
    const saturated = await dispatcher.claimNext("worker-fair-a", { now, candidateOrganizations: 32 });
    expect(saturated?.orgId).toBe(orgId);

    // The successful A claim advances A behind B. The next poll must make bounded progress for B
    // instead of churning through A's saturated backlog or returning null.
    const fair = await dispatcher.claimNext("worker-fair-b", { now: new Date(now.getTime() + 1), candidateOrganizations: 32 });
    expect(fair?.orgId).toBe(other.body.organization.id);
    expect(fair?.callId).toBe(b1.id);

    await dispatcher.cancelCall(orgId, saturated!.callId, { actorType: "system" }, new Date(now.getTime() + 2));
    await dispatcher.cancelCall(other.body.organization.id, fair!.callId, { actorType: "system" }, new Date(now.getTime() + 3));
    const remainingA = [a1.id, a2.id].find((id) => id !== saturated!.callId)!;
    await dispatcher.cancelCall(orgId, remainingA, { actorType: "system" }, new Date(now.getTime() + 4));
  });

  it("dead-letters scheduled Calls deterministically when execution-time resolution becomes invalid", async () => {
    const extra = await createAssistant(app, cookie, "Will be deleted before eligibility");
    const earliest = new Date(Date.now() + 60 * 60_000);
    const scheduled = await createScheduled(app, cookie, extra.assistant.id, phoneNumberId, "+14155552066", earliest);
    await db.db.update(assistants).set({ deletedAt: new Date() }).where(and(eq(assistants.orgId, orgId), eq(assistants.id, extra.assistant.id)));
    await rebaseScheduledWindows(db, [scheduled.id]);
    const claim = await dispatcher.claimNext("worker-invalid-resolution", { now: new Date(0) });
    expect(claim).toBeNull();
    const storedJob = await jobFor(db, scheduled.id);
    const [storedCall] = await db.db.select().from(calls).where(eq(calls.id, scheduled.id)).limit(1);
    expect(storedJob.state).toBe("dead_letter");
    expect(storedCall?.status).toBe("ended");
  });

  it("rejects direct-SQL capacity, sequence and cross-tenant ownership fabrication", async () => {
    await db.db.update(organizationConcurrencyLimits).set({ concurrencyLimit: 1 }).where(eq(organizationConcurrencyLimits.orgId, orgId));
    const held = await createWeb(app, cookie, assistantId);
    const waiting = await createWeb(app, cookie, assistantId);
    const now = new Date(Date.now() + 1000);
    const heldClaim = await dispatcher.claimNext("worker-sql-held", { now, leaseMs: 30_000 });
    expect(heldClaim?.callId).toBe(held.id);
    const waitingJob = await jobFor(db, waiting.id);

    await expect(db.db.delete(callConcurrencyLeases).where(eq(callConcurrencyLeases.jobId, heldClaim!.jobId))).rejects.toThrow();
    await expect(db.db.delete(callDispatchAttempts).where(eq(callDispatchAttempts.id, heldClaim!.attemptId))).rejects.toThrow();
    await expect(db.db.delete(callRuntimeResolutions).where(eq(callRuntimeResolutions.callId, heldClaim!.callId))).rejects.toThrow();
    const directUpdateResult = await db.db.update(callDispatchJobs).set({ state: "cancelled", cancelledAt: now, updatedAt: now }).where(eq(callDispatchJobs.id, waitingJob.id));
    expect(directUpdateResult).toEqual([]);
    await expect(db.db.delete(callDispatchJobs).where(eq(callDispatchJobs.id, waitingJob.id)))
      .rejects.toThrow();

    await expect(db.db.transaction(async (tx) => {
      const tokenHash = sha256Hex("fabricated-token");
      const attemptId = newId("callDispatchAttempt");
      await tx.insert(callDispatchAttempts).values({
        id: attemptId, orgId, jobId: waitingJob.id, callId: waiting.id, sequence: 1, state: "leased", workerId: "sql-attacker",
        leaseTokenHash: tokenHash, leaseStartedAt: now, leaseExpiresAt: new Date(now.getTime() + 30_000), createdAt: now, updatedAt: now,
      });
      await tx.update(callDispatchJobs).set({ state: "leased", attemptCount: 1, activeAttemptId: attemptId, leasedAt: now, updatedAt: now }).where(eq(callDispatchJobs.id, waitingJob.id));
      await tx.insert(callConcurrencyLeases).values({
        id: newId("callConcurrencyLease"), orgId, jobId: waitingJob.id, attemptId, callId: waiting.id, workerId: "sql-attacker",
        leaseTokenHash: tokenHash, acquiredAt: now, expiresAt: new Date(now.getTime() + 30_000), lastHeartbeatAt: now, createdAt: now, updatedAt: now,
      });
    })).rejects.toThrow();

    await expect(db.db.insert(callDispatchAttempts).values({
      id: newId("callDispatchAttempt"), orgId, jobId: waitingJob.id, callId: waiting.id, sequence: 2,
      state: "dead_letter", workerId: "sql-attacker", failureCode: "bad", failureMessage: "bad", completedAt: now, createdAt: now, updatedAt: now,
    })).rejects.toThrow();

    const other = await signup(app, "dispatcher-sql-other@example.com", "Dispatcher SQL Other");
    const otherAssistant = await createAssistant(app, other.cookie, "SQL other assistant");
    const otherCall = await createWeb(app, other.cookie, otherAssistant.assistant.id);
    await expect(db.db.insert(callDispatchAttempts).values({
      id: newId("callDispatchAttempt"), orgId: other.body.organization.id, jobId: waitingJob.id, callId: otherCall.id, sequence: 1,
      state: "dead_letter", workerId: "sql-attacker", failureCode: "bad", failureMessage: "bad", completedAt: now, createdAt: now, updatedAt: now,
    })).rejects.toThrow();

    await dispatcher.cancelCall(orgId, heldClaim!.callId, { actorType: "system" }, new Date(now.getTime() + 1));
    await dispatcher.cancelCall(orgId, waiting.id, { actorType: "system" }, new Date(now.getTime() + 2));
    await dispatcher.cancelCall(other.body.organization.id, otherCall.id, { actorType: "system" }, new Date(now.getTime() + 3));
  });
});
