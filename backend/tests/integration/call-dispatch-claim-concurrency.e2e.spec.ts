import { createHash } from "node:crypto";
import postgres, { type Sql } from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { newId } from "../../src/common/security/ids.js";
import {
  type ClaimFaultPoint,
  DispatchClaimFaultInjectedError,
} from "../../src/modules/calls/call-dispatcher.service.js";
import type { DispatcherHarness, DispatcherTenant } from "../helpers/dispatcher-phase1b21.js";
import {
  allocationUsage,
  closeDispatcherHarness,
  createDispatcherHarness,
  createScheduledCall,
  createTenant,
  createWebCall,
  currentFairnessTurn,
  dispatcherState,
  endCallViaService,
  readJob,
  setConcurrencyLimit,
  databaseNow,
  waitUntilDatabaseTime,
} from "../helpers/dispatcher-phase1b21.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function markedSql(applicationName: string): Promise<Sql> {
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  return postgres(url, { max: 1, prepare: false, connection: { application_name: applicationName } });
}

async function waitForBlockedQuery(observer: Sql, applicationName: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await observer<{ wait_event_type: string | null; state: string; query: string }[]>`
      SELECT wait_event_type, state, query
      FROM pg_stat_activity
      WHERE application_name = ${applicationName}
        AND pid <> pg_backend_pid()
      ORDER BY backend_start DESC
      LIMIT 1
    `;
    if (rows[0]?.state === "active" && rows[0].wait_event_type === "Lock") return;
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
  }
  throw new Error(`query did not block on the controlled lock: ${applicationName}`);
}

async function waitForAdvisoryWaiter(observer: Sql, lockKey: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await observer<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting
      FROM pg_locks
      WHERE locktype = 'advisory'
        AND granted = false
        AND objid = ${lockKey}
    `;
    if ((rows[0]?.waiting ?? 0) > 0) return;
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
  }
  throw new Error(`transaction did not reach controlled advisory barrier: ${lockKey}`);
}

async function installAdvisoryPauseOnLeaseInsert(harness: DispatcherHarness, lockKey: number): Promise<void> {
  await harness.sql.unsafe(`
    CREATE OR REPLACE FUNCTION phase1b21_pause_lease_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(${lockKey});
      RETURN NEW;
    END $$;
  `);
  await harness.sql.unsafe(`
    DROP TRIGGER IF EXISTS phase1b21_pause_lease_insert_trigger ON call_concurrency_leases;
    CREATE TRIGGER phase1b21_pause_lease_insert_trigger
    AFTER INSERT ON call_concurrency_leases
    FOR EACH ROW EXECUTE FUNCTION phase1b21_pause_lease_insert();
  `);
}

async function removeAdvisoryPauseOnLeaseInsert(harness: DispatcherHarness): Promise<void> {
  await harness.sql.unsafe("DROP TRIGGER IF EXISTS phase1b21_pause_lease_insert_trigger ON call_concurrency_leases");
  await harness.sql.unsafe("DROP FUNCTION IF EXISTS phase1b21_pause_lease_insert()");
}

async function installAdvisoryPauseOnCallEnd(harness: DispatcherHarness, lockKey: number): Promise<void> {
  await harness.sql.unsafe(`
    CREATE OR REPLACE FUNCTION phase1b21_pause_call_end() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.status = 'ended' AND OLD.status <> 'ended' THEN
        PERFORM pg_advisory_xact_lock(${lockKey});
      END IF;
      RETURN NEW;
    END $$;
  `);
  await harness.sql.unsafe(`
    DROP TRIGGER IF EXISTS phase1b21_pause_call_end_trigger ON calls;
    CREATE TRIGGER phase1b21_pause_call_end_trigger
    BEFORE UPDATE OF status ON calls
    FOR EACH ROW EXECUTE FUNCTION phase1b21_pause_call_end();
  `);
}

async function removeAdvisoryPauseOnCallEnd(harness: DispatcherHarness): Promise<void> {
  await harness.sql.unsafe("DROP TRIGGER IF EXISTS phase1b21_pause_call_end_trigger ON calls");
  await harness.sql.unsafe("DROP FUNCTION IF EXISTS phase1b21_pause_call_end()");
}

async function rawAdmissionTx(tx: Sql, tenant: DispatcherTenant, callId: string, workerId: string, now: Date) {
  const jobs = await tx<{ id: string; attempt_count: number }[]>`
    SELECT id, attempt_count FROM call_dispatch_jobs WHERE call_id = ${callId} FOR UPDATE
  `;
  expect(jobs).toHaveLength(1);
  const job = jobs[0]!;
  const sequence = job.attempt_count + 1;
  const attemptId = newId("callDispatchAttempt");
  const leaseId = newId("callConcurrencyLease");
  const tokenHash = createHash("sha256").update(`phase1b21-${attemptId}`).digest("hex");
  const acquiredAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + 60_000).toISOString();

  await tx`
    INSERT INTO call_dispatch_attempts (
      id, org_id, job_id, call_id, sequence, state, worker_id, lease_token_hash,
      lease_started_at, lease_expires_at, created_at, updated_at
    ) VALUES (
      ${attemptId}, ${tenant.orgId}, ${job.id}, ${callId}, ${sequence}, 'leased', ${workerId}, ${tokenHash},
      ${acquiredAt}, ${expiresAt}, ${acquiredAt}, ${acquiredAt}
    )
  `;
  await tx`
    UPDATE call_dispatch_jobs
    SET state = 'leased', attempt_count = ${sequence}, active_attempt_id = ${attemptId}, leased_at = ${acquiredAt}, updated_at = ${acquiredAt}
    WHERE id = ${job.id}
  `;
  await tx`
    INSERT INTO call_concurrency_leases (
      id, org_id, job_id, attempt_id, call_id, worker_id, lease_token_hash,
      acquired_at, expires_at, last_heartbeat_at, created_at, updated_at
    ) VALUES (
      ${leaseId}, ${tenant.orgId}, ${job.id}, ${attemptId}, ${callId}, ${workerId}, ${tokenHash},
      ${acquiredAt}, ${expiresAt}, ${acquiredAt}, ${acquiredAt}, ${acquiredAt}
    )
  `;
}

async function runFairnessScenario(candidateOrganizations: number): Promise<void> {
  const harness = await createDispatcherHarness();
  try {
    const hot = await createTenant(harness, `fair-hot-${candidateOrganizations}`, { phoneNumber: "+14155553001" });
    const smallB = await createTenant(harness, `fair-b-${candidateOrganizations}`, { phoneNumber: "+14155553002" });
    const smallC = await createTenant(harness, `fair-c-${candidateOrganizations}`, { phoneNumber: "+14155553003" });
    await setConcurrencyLimit(harness, hot.orgId, 10);
    await setConcurrencyLimit(harness, smallB.orgId, 10);
    await setConcurrencyLimit(harness, smallC.orgId, 10);

    const hotCalls: Array<{ id: string }> = [];
    for (let index = 0; index < 8; index += 1) hotCalls.push(await createWebCall(harness, hot));
    const bCall = await createWebCall(harness, smallB);
    const cCall = await createWebCall(harness, smallC);

    // Keep hot at turn 0. Move B/C to later turns using the production sequence so hot wins first.
    await harness.sql`
      UPDATE organization_concurrency_limits
      SET last_dispatch_turn = nextval('call_dispatch_fairness_turn_seq')
      WHERE org_id = ${smallB.orgId}
    `;
    await harness.sql`
      UPDATE organization_concurrency_limits
      SET last_dispatch_turn = nextval('call_dispatch_fairness_turn_seq')
      WHERE org_id = ${smallC.orgId}
    `;

    const frozenNow = new Date(Date.now() + 5_000);
    const winners: string[] = [];
    for (let poll = 0; poll < 3; poll += 1) {
      const claim = await harness.dispatcher.claimNext(`worker.fair-${candidateOrganizations}-${poll}`, {
        now: frozenNow,
        candidateOrganizations,
      });
      expect(claim).toBeTruthy();
      winners.push(claim!.callId);
    }

    expect(winners[0]).toBe(hotCalls[0]!.id);
    expect(winners).toContain(bCall.id);
    expect(winners).toContain(cCall.id);
    expect(winners.filter((id) => hotCalls.some((call) => call.id === id))).toHaveLength(1);

    const turns = await Promise.all([
      currentFairnessTurn(harness, hot.orgId),
      currentFairnessTurn(harness, smallB.orgId),
      currentFairnessTurn(harness, smallC.orgId),
    ]);
    expect(new Set(turns).size).toBe(3);
    expect(Math.min(...turns)).toBeGreaterThan(0);
  } finally {
    await closeDispatcherHarness(harness);
  }
}

describe.sequential("Phase 1B.2.1 concurrent claim admission", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    if (harness) {
      await removeAdvisoryPauseOnLeaseInsert(harness).catch(() => undefined);
      await removeAdvisoryPauseOnCallEnd(harness).catch(() => undefined);
    }
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it("admits exactly min(capacity, eligible jobs, workers) under a 10-worker claim storm", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "storm");
    await setConcurrencyLimit(harness, tenant.orgId, 4);
    const calls = await Promise.all(Array.from({ length: 7 }, () => createWebCall(harness!, tenant)));
    const start = deferred<void>();
    const now = new Date(Date.now() + 5_000);
    const workers = Array.from({ length: 10 }, (_, index) => (async () => {
      await start.promise;
      return harness!.dispatcher.claimNext(`worker.storm-${index}`, { now, candidateOrganizations: 1 });
    })());
    start.resolve();
    const results = await Promise.all(workers);
    const claims = results.filter((claim): claim is NonNullable<typeof claim> => claim !== null);

    expect(claims).toHaveLength(4);
    expect(new Set(claims.map((claim) => claim.callId)).size).toBe(4);
    expect(new Set(claims.map((claim) => claim.jobId)).size).toBe(4);
    expect(new Set(claims.map((claim) => claim.attemptId)).size).toBe(4);
    expect(claims.every((claim) => calls.some((call) => call.id === claim.callId))).toBe(true);

    const usage = await allocationUsage(harness, tenant.orgId);
    expect(usage).toMatchObject({ concurrency_limit: 4, active_lease_count: 4, actual: 4 });
    const active = await harness.sql<any[]>`
      SELECT call_id, job_id, attempt_id, count(*) OVER (PARTITION BY call_id) AS per_call,
             count(*) OVER (PARTITION BY job_id) AS per_job
      FROM call_concurrency_leases
      WHERE org_id = ${tenant.orgId} AND released_at IS NULL
    `;
    expect(active).toHaveLength(4);
    expect(active.every((row) => Number(row.per_call) === 1 && Number(row.per_job) === 1)).toBe(true);
  });

  it("serializes a limit reduction that commits first against a blocked second admission", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "limit-first");
    await setConcurrencyLimit(harness, tenant.orgId, 2);
    const active = await createWebCall(harness, tenant);
    const waiting = await createWebCall(harness, tenant);
    const now = new Date(Date.now() + 5_000);
    expect((await harness.dispatcher.claimNext("worker.limit-existing", { now }))?.callId).toBe(active.id);

    const limiter = await markedSql("phase1b21-limit-first");
    const admission = await markedSql("phase1b21-admission-blocked");
    const limiterTx = deferred<void>();
    try {
      const limitWork = limiter.begin(async (tx) => {
        await tx`UPDATE organization_concurrency_limits SET concurrency_limit = 1 WHERE org_id = ${tenant.orgId}`;
        await limiterTx.promise;
      });
      await waitForBlockedQuery(harness.sql, "phase1b21-limit-first").catch(() => undefined);

      const admissionWork = admission.begin(async (tx) => {
        await rawAdmissionTx(tx, tenant, waiting.id, "worker.sql-limit-blocked", new Date(now.getTime() + 1));
      });
      const admissionAssertion = expect(admissionWork).rejects.toMatchObject({ code: "23514" });
      await waitForBlockedQuery(harness.sql, "phase1b21-admission-blocked");
      limiterTx.resolve();
      await limitWork;
      await admissionAssertion;
    } finally {
      limiterTx.resolve();
      await limiter.end({ timeout: 2 });
      await admission.end({ timeout: 2 });
    }

    const usage = await allocationUsage(harness, tenant.orgId);
    expect(usage).toMatchObject({ concurrency_limit: 1, active_lease_count: 1, actual: 1 });
    const waitingState = await dispatcherState(harness, waiting.id);
    expect(waitingState.job.state).toBe("pending");
    expect(waitingState.attempts).toHaveLength(0);
    expect(waitingState.leases).toHaveLength(0);
  });

  it("rejects a concurrent limit reduction below usage when admission wins serialization first", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "admission-first");
    await setConcurrencyLimit(harness, tenant.orgId, 2);
    const first = await createWebCall(harness, tenant);
    const second = await createWebCall(harness, tenant);
    const now = new Date(Date.now() + 5_000);
    expect((await harness.dispatcher.claimNext("worker.admission-existing", { now }))?.callId).toBe(first.id);

    const lockKey = 902_121;
    const lockHolder = await markedSql("phase1b21-advisory-holder");
    const limiter = await markedSql("phase1b21-limit-blocked");
    await lockHolder`SELECT pg_advisory_lock(${lockKey})`;
    await installAdvisoryPauseOnLeaseInsert(harness, lockKey);
    try {
      const claimPromise = harness.dispatcher.claimNext("worker.admission-winner", { now: new Date(now.getTime() + 1), candidateOrganizations: 1 });
      // Wait until the claim reaches the lease INSERT barrier. At this point it owns Call/job and
      // the organization allocation row, making the desired serialization order deterministic.
      await waitForAdvisoryWaiter(harness.sql, lockKey);
      const limitPromise = limiter`
        UPDATE organization_concurrency_limits SET concurrency_limit = 1 WHERE org_id = ${tenant.orgId}
      `;
      const limitAssertion = expect(limitPromise).rejects.toMatchObject({ code: "23514" });
      await waitForBlockedQuery(harness.sql, "phase1b21-limit-blocked");
      await lockHolder`SELECT pg_advisory_unlock(${lockKey})`;
      const claim = await claimPromise;
      expect(claim?.callId).toBe(second.id);
      await limitAssertion;
    } finally {
      await lockHolder`SELECT pg_advisory_unlock_all()`;
      await lockHolder.end({ timeout: 2 });
      await limiter.end({ timeout: 2 });
      await removeAdvisoryPauseOnLeaseInsert(harness);
    }

    const usage = await allocationUsage(harness, tenant.orgId);
    expect(usage).toMatchObject({ concurrency_limit: 2, active_lease_count: 2, actual: 2 });
  });

  it.each([1, 2, 32])("bounds hot-tenant starvation with candidate window %i under an identical clock", async (window) => {
    await runFairnessScenario(window);
  });

  it("advances fairness past a saturated organization so window=1 cannot permanently hide available tenants", async () => {
    harness = await createDispatcherHarness();
    const saturated = await createTenant(harness, "saturated-a", { phoneNumber: "+14155553101" });
    const available = await createTenant(harness, "available-b", { phoneNumber: "+14155553102" });
    await setConcurrencyLimit(harness, saturated.orgId, 1);
    await setConcurrencyLimit(harness, available.orgId, 1);
    const satFirst = await createWebCall(harness, saturated);
    const satBacklog = await createWebCall(harness, saturated);
    const availableCall = await createWebCall(harness, available);
    const frozenNow = new Date(Date.now() + 5_000);
    expect((await harness.dispatcher.claimNext("worker.saturate", { now: frozenNow, candidateOrganizations: 1 }))?.callId).toBe(satFirst.id);

    // Put the available tenant just behind the now-saturated tenant using the production sequence.
    await harness.sql`
      UPDATE organization_concurrency_limits
      SET last_dispatch_turn = nextval('call_dispatch_fairness_turn_seq')
      WHERE org_id = ${available.orgId}
    `;
    const beforeSatTurn = await currentFairnessTurn(harness, saturated.orgId);
    expect(await harness.dispatcher.claimNext("worker.saturated-skip", { now: frozenNow, candidateOrganizations: 1 })).toBeNull();
    const afterSatTurn = await currentFairnessTurn(harness, saturated.orgId);
    expect(afterSatTurn).toBeGreaterThan(beforeSatTurn);
    const progressed = await harness.dispatcher.claimNext("worker.available-progress", { now: frozenNow, candidateOrganizations: 1 });
    expect(progressed?.callId).toBe(availableCall.id);
    expect(progressed?.callId).not.toBe(satBacklog.id);
  });

  it("cancellation owns Call/job serialization first: the losing claimant creates no attempt, lease, or runtime", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "cancel-first");
    const earliest = new Date(Date.now() + 3_600_000);
    const call = await createScheduledCall(harness, tenant, earliest, new Date(earliest.getTime() + 60_000), { number: "+14155553201" });
    const lockKey = 902_122;
    const lockHolder = await markedSql("phase1b21-cancel-holder");
    await lockHolder`SELECT pg_advisory_lock(${lockKey})`;
    await installAdvisoryPauseOnCallEnd(harness, lockKey);
    try {
      const cancelPromise = harness.dispatcher.cancelCall(tenant.orgId, call.id, { actorType: "system", reason: "test.cancel_wins" }, earliest);
      // Cancellation reaches the Call status transition only after locking Call + job and marking
      // the job cancelled. Its BEFORE status trigger then blocks on our advisory lock.
      await waitForAdvisoryWaiter(harness.sql, lockKey);
      const claim = await harness.dispatcher.claimNext("worker.cancel-loser", { now: earliest, candidateOrganizations: 1 });
      expect(claim).toBeNull();
      await lockHolder`SELECT pg_advisory_unlock(${lockKey})`;
      await cancelPromise;
    } finally {
      await lockHolder`SELECT pg_advisory_unlock_all()`;
      await lockHolder.end({ timeout: 2 });
      await removeAdvisoryPauseOnCallEnd(harness);
    }

    const state = await dispatcherState(harness, call.id);
    expect(state.call.status).toBe("ended");
    expect(state.job.state).toBe("cancelled");
    expect(state.attempts).toHaveLength(0);
    expect(state.resolutions).toHaveLength(0);
    expect(state.leases.filter((lease: any) => lease.released_at === null)).toHaveLength(0);
    expect(state.allocation.active_lease_count).toBe(0);
  });

  it("claim commits first while a concurrent Call end waits, then terminal cleanup releases capacity exactly once", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "claim-first");
    const call = await createWebCall(harness, tenant);
    const lockKey = 902_123;
    const lockHolder = await markedSql("phase1b21-claim-holder");
    await lockHolder`SELECT pg_advisory_lock(${lockKey})`;
    await installAdvisoryPauseOnLeaseInsert(harness, lockKey);
    const now = new Date(Date.now() + 5_000);
    try {
      const claimPromise = harness.dispatcher.claimNext("worker.claim-first", { now, candidateOrganizations: 1 });
      await waitForAdvisoryWaiter(harness.sql, lockKey);
      const endPromise = endCallViaService(harness, tenant, call.id, new Date(now.getTime() + 1));
      await lockHolder`SELECT pg_advisory_unlock(${lockKey})`;
      const claim = await claimPromise;
      expect(claim?.callId).toBe(call.id);
      await endPromise;
    } finally {
      await lockHolder`SELECT pg_advisory_unlock_all()`;
      await lockHolder.end({ timeout: 2 });
      await removeAdvisoryPauseOnLeaseInsert(harness);
    }

    const state = await dispatcherState(harness, call.id);
    expect(state.call.status).toBe("ended");
    expect(state.job.state).toBe("completed");
    expect(state.leases).toHaveLength(1);
    expect(state.leases[0].released_at).not.toBeNull();
    expect(state.allocation.active_lease_count).toBe(0);
    expect((await allocationUsage(harness, tenant.orgId)).actual).toBe(0);
  });
});

const faultPoints: ClaimFaultPoint[] = [
  "after_runtime_resolution",
  "after_call_transition",
  "after_attempt_insert",
  "after_job_lease_update",
  "before_capacity_lease_insert",
  "after_capacity_lease_insert",
];

describe.sequential("Phase 1B.2.1 claim transaction rollback injection", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it.each(faultPoints)("rolls back every claim-owned mutation at %s and permits a healthy retry", async (faultAt) => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, `fault-${faultAt}`);
    // A real 'scheduled' Call, so the fault points inside the scheduled-admission
    // runtime-resolution branch are actually reached. The window is measured on the DATABASE
    // clock, which is the one `create` judges it against, and is wide enough to survive the
    // request latency of a loaded suite. `schedule_earliest_at` is immutable once written, so
    // this margin is the only chance to get it right -- the previous one second, taken from
    // the application clock, was routinely gone before the request landed.
    const earliest = new Date((await databaseNow(harness)).getTime() + 5_000);
    const call = await createScheduledCall(harness, tenant, earliest, new Date(earliest.getTime() + 3_600_000), { number: "+14155553301" });
    await waitUntilDatabaseTime(harness, earliest);

    await expect(harness.dispatcher.claimNext("worker.fault", { faultAt, candidateOrganizations: 1 }))
      .rejects.toBeInstanceOf(DispatchClaimFaultInjectedError);

    const rolledBack = await dispatcherState(harness, call.id);
    expect(rolledBack.call.status).toBe("scheduled");
    expect(rolledBack.call.resolved_assistant_version_id).toBeNull();
    expect(rolledBack.job.state).toBe("pending");
    expect(rolledBack.job.attempt_count).toBe(0);
    expect(rolledBack.job.active_attempt_id).toBeNull();
    expect(rolledBack.resolutions).toHaveLength(0);
    expect(rolledBack.attempts).toHaveLength(0);
    expect(rolledBack.leases).toHaveLength(0);
    expect(rolledBack.allocation.active_lease_count).toBe(0);

    const healthy = await harness.dispatcher.claimNext("worker.healthy", { candidateOrganizations: 1 });
    expect(healthy).toMatchObject({ callId: call.id, attempt: 1 });
    expect((await readJob(harness, call.id)).attempt_count).toBe(1);
  });
});
