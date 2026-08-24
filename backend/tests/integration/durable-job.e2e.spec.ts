import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterEach, describe, expect, it } from "vitest";
import postgres, { type Sql } from "postgres";
import { Database } from "../../src/common/db/database.js";
import { DurableJobService } from "../../src/modules/durable-jobs/durable-job.service.js";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

type Harness = { app: NestFastifyApplication; jobs: DurableJobService; sql: Sql };

async function createHarness(): Promise<Harness> {
  await recreateTestDatabase();
  const app = await createIntegrationApp();
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  return { app, jobs: app.get(DurableJobService), sql: postgres(url, { max: 5, prepare: false }) };
}

async function closeHarness(harness: Harness | undefined): Promise<void> {
  if (!harness) return;
  await harness.sql.end({ timeout: 2 });
  await harness.app.close();
}

async function createOrg(harness: Harness, suffix: string): Promise<string> {
  const signup = await harness.app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email: `djob-${suffix}@example.com`, password: "correct-horse-battery-staple", organizationName: `Durable Job ${suffix}` },
  });
  expect(signup.statusCode).toBe(201);
  return json<any>(signup).organization.id as string;
}

async function expireLease(harness: Harness, jobId: string): Promise<void> {
  const [row] = await harness.sql<{ lease_expires_at: string }[]>`SELECT lease_expires_at::text AS lease_expires_at FROM durable_jobs WHERE id = ${jobId}`;
  const expiresAt = row?.lease_expires_at;
  if (!expiresAt) throw new Error("job has no lease");
  await harness.sql`SELECT pg_sleep(GREATEST(EXTRACT(EPOCH FROM (${expiresAt}::timestamptz - clock_timestamp())), 0) + 0.025)`;
}

async function waitUntil(harness: Harness, at: string): Promise<void> {
  await harness.sql`SELECT pg_sleep(GREATEST(EXTRACT(EPOCH FROM (${at}::timestamptz - clock_timestamp())), 0) + 0.025)`;
}

describe.sequential("Phase 2 generic durable job engine", () => {
  let harness: Harness | undefined;

  afterEach(async () => {
    await closeHarness(harness);
    harness = undefined;
  });

  it("takes a job from enqueue through claim to success", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "happy-path");
    const { jobId } = await harness.jobs.enqueue(orgId, "test.kind", { hello: "world" });

    const claim = await harness.jobs.claimNext("test.kind", "worker-1");
    expect(claim).toMatchObject({ jobId, orgId, kind: "test.kind", payload: { hello: "world" }, attempt: 1 });

    await expect(harness.jobs.claimNext("test.kind", "worker-2")).resolves.toBeNull();

    await expect(harness.jobs.reportSuccess(orgId, jobId, "wrong-token")).rejects.toMatchObject({ code: "DURABLE_JOB_LEASE_NOT_OWNED" });
    await harness.jobs.reportSuccess(orgId, jobId, claim!.leaseToken, { output: 42 });

    const [row] = await harness.sql<{ state: string; result: { output: number }; completed_at: string | null }[]>`SELECT state, result, completed_at FROM durable_jobs WHERE id = ${jobId}`;
    expect(row?.state).toBe("succeeded");
    expect(row?.result).toEqual({ output: 42 });
    expect(row?.completed_at).not.toBeNull();
  });

  it("only claims a kind-matching job that is actually eligible", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "kind-filter");
    await harness.jobs.enqueue(orgId, "kind.a", {});
    const { jobId: bId } = await harness.jobs.enqueue(orgId, "kind.b", {});

    const claimA = await harness.jobs.claimNext("kind.b", "worker-1");
    expect(claimA?.jobId).toBe(bId);
    expect(await harness.jobs.claimNext("kind.b", "worker-1")).toBeNull();
  });

  it("retries a retryable failure with backoff and dead-letters on attempt exhaustion", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "retry");
    const { jobId } = await harness.jobs.enqueue(orgId, "test.kind", {}, { maxAttempts: 2 });

    const first = await harness.jobs.claimNext("test.kind", "worker-1");
    expect(first?.attempt).toBe(1);
    const failed1 = await harness.jobs.reportFailure(orgId, jobId, first!.leaseToken, { code: "transient", retryable: true, message: "boom" });
    expect(failed1.state).toBe("retry_wait");
    await waitUntil(harness, failed1.nextEligibleAt!);

    const second = await harness.jobs.claimNext("test.kind", "worker-2");
    expect(second?.attempt).toBe(2);
    const failed2 = await harness.jobs.reportFailure(orgId, jobId, second!.leaseToken, { code: "transient", retryable: true, message: "boom again" });
    expect(failed2).toEqual({ state: "dead_letter" });

    const [row] = await harness.sql<{ state: string; last_error_code: string; attempts: number }[]>`SELECT state, last_error_code, attempts FROM durable_jobs WHERE id = ${jobId}`;
    expect(row).toMatchObject({ state: "dead_letter", last_error_code: "transient", attempts: 2 });
  });

  it("dead-letters immediately on a non-retryable failure", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "non-retryable");
    const { jobId } = await harness.jobs.enqueue(orgId, "test.kind", {});
    const claim = await harness.jobs.claimNext("test.kind", "worker-1");
    const result = await harness.jobs.reportFailure(orgId, jobId, claim!.leaseToken, { code: "fatal", retryable: false });
    expect(result).toEqual({ state: "dead_letter" });
  });

  it("cancels a pending or leased job idempotently and refuses further mutation", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "cancel");
    const { jobId } = await harness.jobs.enqueue(orgId, "test.kind", {});
    const claim = await harness.jobs.claimNext("test.kind", "worker-1");
    await harness.jobs.cancel(orgId, jobId);
    await harness.jobs.cancel(orgId, jobId); // idempotent no-op
    const [row] = await harness.sql<{ state: string }[]>`SELECT state FROM durable_jobs WHERE id = ${jobId}`;
    expect(row?.state).toBe("cancelled");
    await expect(harness.jobs.reportSuccess(orgId, jobId, claim!.leaseToken)).rejects.toMatchObject({ code: "DURABLE_JOB_LEASE_STALE" });
  });

  it("rejects a heartbeat/report on an expired lease and lets recoverExpired reclaim it exactly once under concurrent sweeps", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "recovery");
    const { jobId } = await harness.jobs.enqueue(orgId, "test.kind", {});
    const claim = await harness.jobs.claimNext("test.kind", "worker-1", { leaseMs: 1_000 });
    await expireLease(harness, jobId);

    await expect(harness.jobs.heartbeat(orgId, jobId, claim!.leaseToken)).rejects.toMatchObject({ code: "DURABLE_JOB_LEASE_EXPIRED" });

    const [a, b] = await Promise.all([harness.jobs.recoverExpired(), harness.jobs.recoverExpired()]);
    expect(a.recovered + b.recovered).toBe(1);
    expect(a.deadLettered + b.deadLettered).toBe(0);
    const [row] = await harness.sql<{ state: string; last_error_code: string }[]>`SELECT state, last_error_code FROM durable_jobs WHERE id = ${jobId}`;
    expect(row).toMatchObject({ state: "retry_wait", last_error_code: "worker_lease_expired" });
  });

  it("lets two workers race claimNext on the same backlog without double-claiming", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "concurrency");
    await Promise.all(Array.from({ length: 5 }, (_, index) => harness!.jobs.enqueue(orgId, "test.kind", { index })));

    const results = await Promise.all(Array.from({ length: 5 }, (_, index) => harness!.jobs.claimNext("test.kind", `worker-${index}`)));
    const claimedIds = results.filter((claim): claim is NonNullable<typeof claim> => claim !== null).map((claim) => claim.jobId);
    expect(new Set(claimedIds).size).toBe(5);
    expect(await harness.jobs.claimNext("test.kind", "worker-extra")).toBeNull();
  });

  it("keeps plaintext lease tokens out of the durable_jobs row", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "token-secrecy");
    const { jobId } = await harness.jobs.enqueue(orgId, "test.kind", {});
    const claim = await harness.jobs.claimNext("test.kind", "worker-1");
    expect(claim!.leaseToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [row] = await harness.sql<{ corpus: string }[]>`SELECT row_to_json(durable_jobs)::text AS corpus FROM durable_jobs WHERE id = ${jobId}`;
    expect(row?.corpus).not.toContain(claim!.leaseToken);
  });

  it("rejects direct-SQL violations of shape, immutability and transition invariants", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "invariants");
    const { jobId } = await harness.jobs.enqueue(orgId, "test.kind", {});

    await expect(harness.sql`UPDATE durable_jobs SET payload = '{"forged":true}'::jsonb WHERE id = ${jobId}`).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`UPDATE durable_jobs SET max_attempts = 99 WHERE id = ${jobId}`).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`UPDATE durable_jobs SET attempts = 4 WHERE id = ${jobId}`).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`UPDATE durable_jobs SET state = 'leased' WHERE id = ${jobId}`).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`UPDATE durable_jobs SET state = 'succeeded' WHERE id = ${jobId}`).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`
      UPDATE durable_jobs
      SET state = 'leased', attempts = 1, worker_id = 'stale-worker', lease_token_hash = repeat('a', 64), lease_expires_at = clock_timestamp() - interval '1 second'
      WHERE id = ${jobId}
    `).rejects.toMatchObject({ code: "23514", constraint_name: "durable_jobs_initial_lease_future_chk" });

    const claim = await harness.jobs.claimNext("test.kind", "worker-1");
    await expect(harness.sql`
      UPDATE durable_jobs SET lease_token_hash = 'forged', worker_id = 'attacker' WHERE id = ${jobId}
    `).rejects.toMatchObject({ code: "23514" });

    await harness.jobs.reportSuccess(orgId, jobId, claim!.leaseToken);
    await expect(harness.sql`UPDATE durable_jobs SET last_error_code = 'x' WHERE id = ${jobId}`).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`UPDATE durable_jobs SET attempts = 0 WHERE id = ${jobId}`).rejects.toMatchObject({ code: "23514" });
  });

  it("rejects a new lease once the durable attempt budget is already exhausted", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "claim-budget");
    await harness.sql`
      INSERT INTO durable_jobs (id, org_id, kind, payload, state, attempts, max_attempts)
      VALUES ('djob-exhausted-fixture', ${orgId}, 'test.kind', '{}'::jsonb, 'pending', 1, 1)
    `;
    expect(await harness.jobs.claimNext("test.kind", "worker-claim-budget")).toBeNull();
    await expect(harness.sql`
      UPDATE durable_jobs
      SET state = 'leased', attempts = 2, worker_id = 'worker-1', lease_token_hash = repeat('a', 64), lease_expires_at = clock_timestamp() + interval '1 minute'
      WHERE id = 'djob-exhausted-fixture'
    `).rejects.toMatchObject({ code: "23514", constraint_name: "durable_jobs_claim_budget_chk" });
  });

  it("rejects renewing an already-expired lease at the trigger level even under a forged direct-SQL timestamp", async () => {
    harness = await createHarness();
    const orgId = await createOrg(harness, "lease-renewal");
    const { jobId } = await harness.jobs.enqueue(orgId, "test.kind", {});
    await harness.jobs.claimNext("test.kind", "worker-1", { leaseMs: 1_000 });
    await expireLease(harness, jobId);
    await expect(harness.sql`
      UPDATE durable_jobs SET lease_expires_at = now() + interval '1 hour' WHERE id = ${jobId}
    `).rejects.toMatchObject({ code: "23514" });
  });
});
