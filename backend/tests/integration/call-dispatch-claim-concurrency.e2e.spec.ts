import { Logger } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, isNull } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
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
  return { assistant, published: json<any>(published) };
}

async function createWeb(app: NestFastifyApplication, cookie: string, assistantId: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
    payload: { transport: { type: "web" }, assistantId },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

async function createScheduled(
  app: NestFastifyApplication,
  cookie: string,
  assistantId: string,
  phoneNumberId: string,
  number: string,
  earliestAt: Date,
) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/calls", headers: { cookie }, payload: {
      assistantId,
      phoneNumberId,
      customer: { number },
      schedulePlan: {
        earliestAt: earliestAt.toISOString(),
        latestAt: new Date(earliestAt.getTime() + 30 * 60_000).toISOString(),
      },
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

async function cancelOpen(dispatcher: CallDispatcherService, db: Database, orgId: string, callId: string, now = new Date()) {
  const [call] = await db.db.select({ status: calls.status }).from(calls).where(eq(calls.id, callId)).limit(1);
  if (call && call.status !== "ended") await dispatcher.cancelCall(orgId, callId, { actorType: "system", reason: "test.cleanup" }, now);
}

function startBarrier(count: number) {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let allReadyResolve!: () => void;
  const allReady = new Promise<void>((resolve) => { allReadyResolve = resolve; });
  return {
    async wait() {
      arrived += 1;
      if (arrived === count) allReadyResolve();
      await gate;
    },
    allReady,
    release,
  };
}

async function waitForBlockedQuery(db: Database, marker: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const rows = await db.client`
      SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE pid <> pg_backend_pid()
          AND query LIKE ${`%${marker}%`}
          AND wait_event_type = 'Lock'
      ) AS blocked
    `;
    if (rows[0]?.blocked) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`query did not block on the controlled lock: ${marker}`);
}

async function waitForAdvisoryWaiter(db: Database): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const rows = await db.client`
      SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND granted = false
      ) AS blocked
    `;
    if (rows[0]?.blocked) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("claim did not reach the controlled advisory-lock barrier");
}

async function createOrgWithCalls(
  app: NestFastifyApplication,
  db: Database,
  index: string,
  callCount: number,
) {
  const owner = await signup(app, `dispatch-fair-${index}@example.com`, `Dispatch Fair ${index}`);
  const assistant = await createAssistant(app, owner.cookie, `Fair assistant ${index}`);
  const callsCreated = [];
  for (let n = 0; n < callCount; n += 1) callsCreated.push(await createWeb(app, owner.cookie, assistant.assistant.id));
  await db.db.update(organizationConcurrencyLimits).set({ concurrencyLimit: Math.max(1, callCount) })
    .where(eq(organizationConcurrencyLimits.orgId, owner.body.organization.id));
  return { cookie: owner.cookie, orgId: owner.body.organization.id as string, assistantId: assistant.assistant.id as string, calls: callsCreated };
}

async function setFairnessOrder(db: Database, orderedOrgIds: string[]): Promise<void> {
  for (let index = 0; index < orderedOrgIds.length; index += 1) {
    await db.db.update(organizationConcurrencyLimits).set({ lastDispatchTurnAt: new Date(index) })
      .where(eq(organizationConcurrencyLimits.orgId, orderedOrgIds[index]!));
  }
}

async function fabricateLease(
  tx: any,
  input: { orgId: string; callId: string; jobId: string; workerId: string; tokenHash: string; now: Date; marker?: string },
) {
  const attemptId = newId("callDispatchAttempt");
  const leaseId = newId("callConcurrencyLease");
  await tx`
    INSERT INTO call_dispatch_attempts (
      id, org_id, job_id, call_id, sequence, state, worker_id, lease_token_hash,
      lease_started_at, lease_expires_at, created_at, updated_at
    ) VALUES (
      ${attemptId}, ${input.orgId}, ${input.jobId}, ${input.callId}, 1, 'leased', ${input.workerId}, ${input.tokenHash},
      ${input.now}, ${new Date(input.now.getTime() + 60_000)}, ${input.now}, ${input.now}
    )
  `;
  await tx`
    UPDATE call_dispatch_jobs SET
      state = 'leased', attempt_count = 1, active_attempt_id = ${attemptId}, leased_at = ${input.now}, updated_at = ${input.now}
    WHERE id = ${input.jobId}
  `;
  if (input.marker) {
    await tx.unsafe(`/* ${input.marker} */ INSERT INTO call_concurrency_leases (
      id, org_id, job_id, attempt_id, call_id, worker_id, lease_token_hash,
      acquired_at, expires_at, last_heartbeat_at, created_at, updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$8,$8,$8)`, [
      leaseId, input.orgId, input.jobId, attemptId, input.callId, input.workerId, input.tokenHash,
      input.now, new Date(input.now.getTime() + 60_000),
    ]);
  } else {
    await tx`
      INSERT INTO call_concurrency_leases (
        id, org_id, job_id, attempt_id, call_id, worker_id, lease_token_hash,
        acquired_at, expires_at, last_heartbeat_at, created_at, updated_at
      ) VALUES (
        ${leaseId}, ${input.orgId}, ${input.jobId}, ${attemptId}, ${input.callId}, ${input.workerId}, ${input.tokenHash},
        ${input.now}, ${new Date(input.now.getTime() + 60_000)}, ${input.now}, ${input.now}, ${input.now}
      )
    `;
  }
  return { attemptId, leaseId };
}

describe.sequential("Phase 1B.2.1 concurrent claim admission", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let dispatcher: CallDispatcherService;
  let callService: CallService;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    dispatcher = app.get(CallDispatcherService);
    callService = app.get(CallService);
  });

  afterAll(async () => { await app?.close(); });

  it("atomically admits exactly min(limit, jobs, workers) under simultaneous worker contention", async () => {
    const fixture = await createOrgWithCalls(app, db, "atomic", 7);
    await db.db.update(organizationConcurrencyLimits).set({ concurrencyLimit: 4 })
      .where(eq(organizationConcurrencyLimits.orgId, fixture.orgId));
    const now = new Date(Date.now() + 2_000);
    const workerCount = 10;
    const barrier = startBarrier(workerCount);
    const workers = Array.from({ length: workerCount }, (_, index) => (async () => {
      await barrier.wait();
      return dispatcher.claimNext(`worker-atomic-${index}`, { now, leaseMs: 60_000 });
    })());
    await barrier.allReady;
    barrier.release();
    const outcomes = await Promise.all(workers);
    const claims = outcomes.filter((claim): claim is NonNullable<typeof claim> => claim !== null);

    expect(claims).toHaveLength(4);
    expect(new Set(claims.map((claim) => claim.callId)).size).toBe(4);
    expect(new Set(claims.map((claim) => claim.jobId)).size).toBe(4);
    expect(new Set(claims.map((claim) => claim.attemptId)).size).toBe(4);

    const activeLeases = await db.db.select().from(callConcurrencyLeases)
      .where(and(eq(callConcurrencyLeases.orgId, fixture.orgId), isNull(callConcurrencyLeases.releasedAt)));
    expect(activeLeases).toHaveLength(4);
    expect(new Set(activeLeases.map((lease) => lease.callId)).size).toBe(4);
    expect(new Set(activeLeases.map((lease) => lease.jobId)).size).toBe(4);
    expect(new Set(activeLeases.map((lease) => lease.attemptId)).size).toBe(4);

    const attempts = await db.db.select().from(callDispatchAttempts).where(eq(callDispatchAttempts.orgId, fixture.orgId));
    expect(attempts).toHaveLength(4);
    expect(attempts.every((attempt) => attempt.sequence === 1 && attempt.state === "leased")).toBe(true);
    const leasedJobs = await db.db.select().from(callDispatchJobs).where(and(
      eq(callDispatchJobs.orgId, fixture.orgId), eq(callDispatchJobs.state, "leased"),
    ));
    expect(leasedJobs).toHaveLength(4);
    for (const job of leasedJobs) {
      expect(activeLeases.filter((lease) => lease.jobId === job.id)).toHaveLength(1);
      expect(attempts.filter((attempt) => attempt.id === job.activeAttemptId)).toHaveLength(1);
    }

    for (const call of fixture.calls) await cancelOpen(dispatcher, db, fixture.orgId, call.id, new Date(now.getTime() + 1));
  });

  it("serializes direct-SQL capacity admission against a concurrent limit decrease in both legal orders", async () => {
    const fixture = await createOrgWithCalls(app, db, "capacity-race", 3);
    await db.db.update(organizationConcurrencyLimits).set({ concurrencyLimit: 2 })
      .where(eq(organizationConcurrencyLimits.orgId, fixture.orgId));
    const now = new Date(Date.now() + 3_000);
    const held = await dispatcher.claimNext("worker-capacity-race-held", { now, leaseMs: 60_000 });
    expect(held).toBeTruthy();
    const waitingCalls = fixture.calls.filter((call) => call.id !== held!.callId);

    // Limit-decrease wins: one active lease makes limit=1 legal. A second direct admission waits
    // on the allocation row, then fails with the database capacity SQLSTATE after the decrease commits.
    let releaseLimit!: () => void;
    let limitLocked!: () => void;
    const limitRelease = new Promise<void>((resolve) => { releaseLimit = resolve; });
    const limitHasLock = new Promise<void>((resolve) => { limitLocked = resolve; });
    const limitWinner = db.client.begin(async (tx) => {
      await tx`/* phase1b21-limit-winner */ UPDATE organization_concurrency_limits SET concurrency_limit = 1 WHERE org_id = ${fixture.orgId}`;
      limitLocked();
      await limitRelease;
    });
    await limitHasLock;

    const firstWaitingJob = await jobFor(db, waitingCalls[0]!.id);
    const blockedAdmission = db.client.begin(async (tx) => fabricateLease(tx, {
      orgId: fixture.orgId,
      callId: waitingCalls[0]!.id,
      jobId: firstWaitingJob.id,
      workerId: "sql-capacity-blocked",
      tokenHash: sha256Hex("sql-capacity-blocked"),
      now: new Date(now.getTime() + 1),
      marker: "phase1b21-capacity-blocked",
    }));
    await waitForBlockedQuery(db, "phase1b21-capacity-blocked");
    releaseLimit();
    await limitWinner;
    await expect(blockedAdmission).rejects.toMatchObject({ code: "23514" });
    const firstJobAfter = await jobFor(db, waitingCalls[0]!.id);
    expect(firstJobAfter).toMatchObject({ state: "pending", attemptCount: 0, activeAttemptId: null });

    // Admission wins: restore limit=2, let the second lease commit while holding the allocation
    // row, then the concurrent limit=1 update must fail rather than commit an over-capacity state.
    await db.db.update(organizationConcurrencyLimits).set({ concurrencyLimit: 2 })
      .where(eq(organizationConcurrencyLimits.orgId, fixture.orgId));
    const secondWaitingJob = await jobFor(db, waitingCalls[1]!.id);
    let releaseAdmission!: () => void;
    let admissionInserted!: () => void;
    const admissionRelease = new Promise<void>((resolve) => { releaseAdmission = resolve; });
    const admissionReady = new Promise<void>((resolve) => { admissionInserted = resolve; });
    const admissionWinner = db.client.begin(async (tx) => {
      await tx`SELECT org_id FROM organization_concurrency_limits WHERE org_id = ${fixture.orgId} FOR UPDATE`;
      const result = await fabricateLease(tx, {
        orgId: fixture.orgId,
        callId: waitingCalls[1]!.id,
        jobId: secondWaitingJob.id,
        workerId: "sql-capacity-winner",
        tokenHash: sha256Hex("sql-capacity-winner"),
        now: new Date(now.getTime() + 2),
      });
      admissionInserted();
      await admissionRelease;
      return result;
    });
    await admissionReady;

    const blockedLimitDecrease = db.client.begin(async (tx) => {
      await tx`/* phase1b21-limit-blocked */ UPDATE organization_concurrency_limits SET concurrency_limit = 1 WHERE org_id = ${fixture.orgId}`;
    });
    await waitForBlockedQuery(db, "phase1b21-limit-blocked");
    releaseAdmission();
    await admissionWinner;
    await expect(blockedLimitDecrease).rejects.toMatchObject({ code: "23514" });

    const active = await db.db.select().from(callConcurrencyLeases).where(and(
      eq(callConcurrencyLeases.orgId, fixture.orgId), isNull(callConcurrencyLeases.releasedAt),
    ));
    const [allocation] = await db.db.select().from(organizationConcurrencyLimits)
      .where(eq(organizationConcurrencyLimits.orgId, fixture.orgId)).limit(1);
    expect(active).toHaveLength(2);
    expect(allocation?.concurrencyLimit).toBe(2);

    for (const call of fixture.calls) await cancelOpen(dispatcher, db, fixture.orgId, call.id, new Date(now.getTime() + 10));
  });

  it("gives concurrently contending eligible organizations bounded forward progress", async () => {
    const a = await createOrgWithCalls(app, db, "fair-concurrent-a", 5);
    const b = await createOrgWithCalls(app, db, "fair-concurrent-b", 1);
    const c = await createOrgWithCalls(app, db, "fair-concurrent-c", 1);
    await setFairnessOrder(db, [a.orgId, b.orgId, c.orgId]);
    const now = new Date(Date.now() + 4_000);
    const barrier = startBarrier(3);
    const claims = await Promise.all(Array.from({ length: 3 }, (_, index) => (async () => {
      await barrier.wait();
      return dispatcher.claimNext(`worker-fair-concurrent-${index}`, { now, candidateOrganizations: 3 });
    })()).map(async (promise, index, all) => {
      if (index === all.length - 1) {
        await barrier.allReady;
        barrier.release();
      }
      return promise;
    }));
    const successful = claims.filter((claim): claim is NonNullable<typeof claim> => claim !== null);
    expect(successful).toHaveLength(3);
    expect(new Set(successful.map((claim) => claim.orgId))).toEqual(new Set([a.orgId, b.orgId, c.orgId]));

    for (const claim of successful) await cancelOpen(dispatcher, db, claim.orgId, claim.callId, new Date(now.getTime() + 1));
    for (const call of a.calls) await cancelOpen(dispatcher, db, a.orgId, call.id, new Date(now.getTime() + 2));
  });

  it("bounds starvation through saturated organizations for candidate windows 1, 2 and default", async () => {
    const saturated = [];
    for (let index = 0; index < 5; index += 1) {
      const fixture = await createOrgWithCalls(app, db, `sat-${index}`, 2);
      await db.db.update(organizationConcurrencyLimits).set({ concurrencyLimit: 1 })
        .where(eq(organizationConcurrencyLimits.orgId, fixture.orgId));
      saturated.push(fixture);
    }
    const available = await createOrgWithCalls(app, db, "sat-available", 3);
    const allOrgIds = [...saturated.map((fixture) => fixture.orgId), available.orgId];
    const farFuture = new Date("2999-01-01T00:00:00.000Z");
    const seedNow = new Date(Date.now() + 5_000);

    for (const fixture of saturated) {
      await db.client`UPDATE organization_concurrency_limits SET last_dispatch_turn_at = ${farFuture} WHERE org_id = ANY(${allOrgIds})`;
      await db.db.update(organizationConcurrencyLimits).set({ lastDispatchTurnAt: new Date(0) })
        .where(eq(organizationConcurrencyLimits.orgId, fixture.orgId));
      const claim = await dispatcher.claimNext(`worker-seed-${fixture.orgId}`, { now: seedNow, candidateOrganizations: 1 });
      expect(claim?.orgId).toBe(fixture.orgId);
    }

    const exerciseWindow = async (window: number | undefined, expectedMaxPolls: number) => {
      await setFairnessOrder(db, allOrgIds);
      let availableClaim: Awaited<ReturnType<CallDispatcherService["claimNext"]>> = null;
      let polls = 0;
      while (!availableClaim && polls < expectedMaxPolls) {
        polls += 1;
        const claim = await dispatcher.claimNext(`worker-window-${window ?? "default"}-${polls}`, {
          now: new Date(seedNow.getTime() + 100 + polls),
          ...(window ? { candidateOrganizations: window } : {}),
        });
        if (claim?.orgId === available.orgId) availableClaim = claim;
        else expect(claim).toBeNull();
      }
      expect(availableClaim?.orgId).toBe(available.orgId);
      expect(polls).toBeLessThanOrEqual(expectedMaxPolls);
      await cancelOpen(dispatcher, db, available.orgId, availableClaim!.callId, new Date(seedNow.getTime() + 500 + polls));
    };

    await exerciseWindow(1, 6);
    await exerciseWindow(2, 3);
    await exerciseWindow(undefined, 1);

    for (const fixture of saturated) {
      for (const call of fixture.calls) await cancelOpen(dispatcher, db, fixture.orgId, call.id, new Date(seedNow.getTime() + 1_000));
    }
    for (const call of available.calls) await cancelOpen(dispatcher, db, available.orgId, call.id, new Date(seedNow.getTime() + 1_001));
  });

  it("serializes claim admission against cancellation when the terminal transition wins first", async () => {
    const fixture = await createOrgWithCalls(app, db, "cancel-race", 1);
    const call = fixture.calls[0]!;
    const now = new Date(Date.now() + 6_000);
    let releaseAllocation!: () => void;
    let allocationLocked!: () => void;
    const release = new Promise<void>((resolve) => { releaseAllocation = resolve; });
    const locked = new Promise<void>((resolve) => { allocationLocked = resolve; });
    const holder = db.client.begin(async (tx) => {
      await tx`SELECT org_id FROM organization_concurrency_limits WHERE org_id = ${fixture.orgId} FOR UPDATE`;
      allocationLocked();
      await release;
    });
    await locked;

    const claimPromise = dispatcher.claimNext("worker-cancel-race", { now });
    await waitForBlockedQuery(db, "organization_concurrency_limits");
    await dispatcher.cancelCall(fixture.orgId, call.id, { actorType: "system", reason: "race.cancel" }, new Date(now.getTime() + 1));
    releaseAllocation();
    await holder;
    expect(await claimPromise).toBeNull();

    const [stored] = await db.db.select().from(calls).where(eq(calls.id, call.id)).limit(1);
    const job = await jobFor(db, call.id);
    const attempts = await db.db.select().from(callDispatchAttempts).where(eq(callDispatchAttempts.jobId, job.id));
    const leases = await db.db.select().from(callConcurrencyLeases).where(eq(callConcurrencyLeases.jobId, job.id));
    expect(stored?.status).toBe("ended");
    expect(job.state).toBe("cancelled");
    expect(attempts).toHaveLength(0);
    expect(leases).toHaveLength(0);
  });

  it("serializes claim admission against Call end when the claim commits first", async () => {
    const fixture = await createOrgWithCalls(app, db, "end-race", 1);
    const call = fixture.calls[0]!;
    const key = 721021;
    await db.client.unsafe(`
      CREATE OR REPLACE FUNCTION phase1b21_block_claim_lease() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.call_id = '${call.id}' THEN PERFORM pg_advisory_xact_lock(${key}); END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER phase1b21_block_claim_lease_trigger
      BEFORE INSERT ON call_concurrency_leases
      FOR EACH ROW EXECUTE FUNCTION phase1b21_block_claim_lease();
    `);

    let releaseAdvisory!: () => void;
    let advisoryHeld!: () => void;
    const release = new Promise<void>((resolve) => { releaseAdvisory = resolve; });
    const held = new Promise<void>((resolve) => { advisoryHeld = resolve; });
    const lockHolder = db.client.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${key})`;
      advisoryHeld();
      await release;
    });
    await held;

    const now = new Date(Date.now() + 7_000);
    const claimPromise = dispatcher.claimNext("worker-end-race", { now, leaseMs: 60_000 });
    await waitForAdvisoryWaiter(db);
    const endPromise = callService.transition(fixture.orgId, call.id, "ended", {
      actorType: "worker", actorId: "worker-end-race", endedReason: "completed",
    });
    await waitForBlockedQuery(db, "calls");
    releaseAdvisory();
    await lockHolder;
    const claim = await claimPromise;
    expect(claim?.callId).toBe(call.id);
    await endPromise;

    await db.client.unsafe("DROP TRIGGER phase1b21_block_claim_lease_trigger ON call_concurrency_leases; DROP FUNCTION phase1b21_block_claim_lease();");
    const [stored] = await db.db.select().from(calls).where(eq(calls.id, call.id)).limit(1);
    const job = await jobFor(db, call.id);
    const active = await db.db.select().from(callConcurrencyLeases).where(and(
      eq(callConcurrencyLeases.jobId, job.id), isNull(callConcurrencyLeases.releasedAt),
    ));
    expect(stored?.status).toBe("ended");
    expect(job.state).toBe("completed");
    expect(active).toHaveLength(0);
  });

  it("rolls back every claim-owned fact at deterministic transaction fault points", async () => {
    const owner = await signup(app, "dispatch-faults@example.com", "Dispatch Faults Org");
    const assistant = await createAssistant(app, owner.cookie, "Fault-injection assistant");
    const orgId = owner.body.organization.id as string;
    const phoneNumberId = "pn_dispatch_faults";
    await db.db.insert(phoneNumbers).values({ id: phoneNumberId, orgId, provider: "test", number: "+14155556000", name: "Faults" });

    const stages = [
      { name: "after_runtime", table: "call_runtime_resolutions", timing: "AFTER INSERT", key: "NEW.call_id" },
      { name: "after_call_queued", table: "calls", timing: "AFTER UPDATE OF status", key: "NEW.id", when: "AND NEW.status = 'queued'" },
      { name: "after_attempt", table: "call_dispatch_attempts", timing: "AFTER INSERT", key: "NEW.call_id" },
      { name: "after_job_leased", table: "call_dispatch_jobs", timing: "AFTER UPDATE OF state", key: "NEW.call_id", when: "AND NEW.state = 'leased'" },
      { name: "before_lease", table: "call_concurrency_leases", timing: "BEFORE INSERT", key: "NEW.call_id" },
      { name: "after_lease", table: "call_concurrency_leases", timing: "AFTER INSERT", key: "NEW.call_id" },
    ];

    for (let index = 0; index < stages.length; index += 1) {
      const stage = stages[index]!;
      const earliest = new Date(Date.now() + (80 + index) * 60_000);
      const call = await createScheduled(app, owner.cookie, assistant.assistant.id, phoneNumberId, `+14155556${String(index).padStart(3, "0")}`, earliest);
      const job = await jobFor(db, call.id);
      expect(call.id).toMatch(/^[A-Za-z0-9_-]+$/);
      const functionName = `phase1b21_fault_${stage.name}`;
      const triggerName = `${functionName}_trigger`;
      await db.client.unsafe(`
        CREATE OR REPLACE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF ${stage.key} = '${call.id}' ${stage.when ?? ""} THEN
            RAISE EXCEPTION 'phase1b21 ${stage.name}' USING ERRCODE = 'P0001';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER ${triggerName} ${stage.timing} ON ${stage.table}
        FOR EACH ROW EXECUTE FUNCTION ${functionName}();
      `);

      await expect(dispatcher.claimNext(`worker-fault-${stage.name}`, { now: earliest, leaseMs: 60_000 }))
        .rejects.toMatchObject({ code: "P0001" });

      const [storedCall] = await db.db.select().from(calls).where(eq(calls.id, call.id)).limit(1);
      const storedJob = await jobFor(db, call.id);
      const resolutions = await db.db.select().from(callRuntimeResolutions).where(eq(callRuntimeResolutions.callId, call.id));
      const attempts = await db.db.select().from(callDispatchAttempts).where(eq(callDispatchAttempts.jobId, job.id));
      const leases = await db.db.select().from(callConcurrencyLeases).where(eq(callConcurrencyLeases.jobId, job.id));
      expect(storedCall?.status).toBe("scheduled");
      expect(storedJob).toMatchObject({ state: "pending", attemptCount: 0, activeAttemptId: null });
      expect(resolutions).toHaveLength(0);
      expect(attempts).toHaveLength(0);
      expect(leases).toHaveLength(0);

      await db.client.unsafe(`DROP TRIGGER ${triggerName} ON ${stage.table}; DROP FUNCTION ${functionName}();`);
      const healthy = await dispatcher.claimNext(`worker-fault-recovery-${stage.name}`, { now: earliest, leaseMs: 60_000 });
      expect(healthy?.callId).toBe(call.id);
      await cancelOpen(dispatcher, db, orgId, call.id, new Date(earliest.getTime() + 1));
    }
  });

  it("keeps the lease token opaque outside the worker and emits only non-secret claim observability", async () => {
    const fixture = await createOrgWithCalls(app, db, "token-security", 1);
    const logSpy = vi.spyOn(Logger.prototype, "log");
    const now = new Date(Date.now() + 8_000);
    const claim = await dispatcher.claimNext("worker-token-security", { now, leaseMs: 60_000 });
    expect(claim).toBeTruthy();
    const token = claim!.leaseToken;
    const hash = sha256Hex(token);

    const [attempt] = await db.db.select().from(callDispatchAttempts).where(eq(callDispatchAttempts.id, claim!.attemptId)).limit(1);
    const [lease] = await db.db.select().from(callConcurrencyLeases).where(eq(callConcurrencyLeases.attemptId, claim!.attemptId)).limit(1);
    expect(attempt?.leaseTokenHash).toBe(hash);
    expect(lease?.leaseTokenHash).toBe(hash);
    expect(JSON.stringify([attempt, lease])).not.toContain(token);

    const persisted = await Promise.all([
      db.db.select().from(callDispatchJobs).where(eq(callDispatchJobs.id, claim!.jobId)),
      db.db.select().from(callRuntimeResolutions).where(eq(callRuntimeResolutions.callId, claim!.callId)),
      db.db.select().from(auditEvents).where(eq(auditEvents.resourceId, claim!.callId)),
      db.db.select().from(outboxEvents).where(eq(outboxEvents.aggregateId, claim!.callId)),
    ]);
    expect(JSON.stringify(persisted)).not.toContain(token);
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(token);
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(fixture.orgId);
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(claim!.callId);
    expect(logSpy.mock.calls.some(([entry]) => JSON.stringify(entry).includes("call_dispatch.claim_success"))).toBe(true);

    const attackerToken = "attacker-plaintext-token";
    let errorMessage = "";
    try {
      await dispatcher.heartbeat(fixture.orgId, claim!.jobId, attackerToken, 30_000, new Date(now.getTime() + 1));
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    expect(errorMessage).not.toContain(attackerToken);
    logSpy.mockRestore();
    await cancelOpen(dispatcher, db, fixture.orgId, claim!.callId, new Date(now.getTime() + 2));
  });
});
