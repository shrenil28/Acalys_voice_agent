import { afterEach, describe, expect, it } from "vitest";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  allocationUsage,
  closeDispatcherHarness,
  createDispatcherHarness,
  createScheduledCall,
  createTenant,
  createWebCall,
  dispatcherState,
  setPendingJobAttemptBudget,
  databaseNow,
  waitUntilDatabaseTime,
} from "../helpers/dispatcher-phase1b21.js";

describe.sequential("Phase 1B.2.2 dispatcher failure authority", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it("linearizes concurrent exact failure replay into one durable retry outcome", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "failure-replay");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 100);
    const claim = await harness.dispatcher.claimNext("worker.failure-replay", {
      now: claimedAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);

    const outcomes = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      harness!.dispatcher.reportFailure(
        tenant.orgId,
        claim!.jobId,
        claim!.leaseToken,
        { code: "provider_timeout", message: "provider timed out", retryable: true },
        new Date(claimedAt.getTime() + index + 1),
      )));
    expect(new Set(outcomes.map((outcome) => JSON.stringify(outcome))).size).toBe(1);
    expect(outcomes[0]).toMatchObject({ state: "retry_wait" });

    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("retry_wait");
    expect(state.job.next_eligible_at.toISOString()).toBe(outcomes[0]!.nextEligibleAt);
    expect(state.attempts).toHaveLength(1);
    expect(state.attempts[0]).toMatchObject({
      state: "retry_wait",
      failure_code: "provider_timeout",
      failure_message: "provider timed out",
    });
    expect(state.leases).toHaveLength(1);
    expect(state.leases[0].released_at).not.toBeNull();
    expect(state.leases[0].release_reason).toBe("failure:provider_timeout");
    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 0, actual: 0 });

    const facts = await harness.sql<{ retry_events: number }[]>`
      SELECT count(*)::int AS retry_events
      FROM outbox_events
      WHERE aggregate_id = ${call.id}
        AND event_type = 'call.dispatch.retry_scheduled'
    `;
    expect(facts[0]).toEqual({ retry_events: 1 });
  });

  it("rejects failure payload drift after the authoritative outcome commits", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "failure-drift");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 5_000);
    const claim = await harness.dispatcher.claimNext("worker.failure-drift", {
      now: claimedAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);
    const first = await harness.dispatcher.reportFailure(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      { code: "provider_timeout", message: "same canonical failure", retryable: true },
      new Date(claimedAt.getTime() + 1),
    );
    expect(first.state).toBe("retry_wait");

    for (const payload of [
      { code: "provider_unavailable", message: "same canonical failure", retryable: true },
      { code: "provider_timeout", message: "different message", retryable: true },
      { code: "provider_timeout", message: "same canonical failure", retryable: false },
    ]) {
      await expect(harness.dispatcher.reportFailure(
        tenant.orgId,
        claim!.jobId,
        claim!.leaseToken,
        payload,
        new Date(claimedAt.getTime() + 2),
      )).rejects.toMatchObject({ code: "DISPATCH_FAILURE_CONFLICT" });
    }

    const state = await dispatcherState(harness, call.id);
    expect(state.job).toMatchObject({
      state: "retry_wait",
      last_failure_code: "provider_timeout",
      last_failure_message: "same canonical failure",
    });
    expect(state.attempts[0]).toMatchObject({
      state: "retry_wait",
      failure_code: "provider_timeout",
      failure_message: "same canonical failure",
    });
  });

  it("rejects wrong ownership and replays an old committed outcome after the next attempt starts", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "failure-stale-token");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 5_000);
    const first = await harness.dispatcher.claimNext("worker.failure-owner-1", {
      now: claimedAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(first?.callId).toBe(call.id);

    await expect(harness.dispatcher.reportFailure(
      tenant.orgId,
      first!.jobId,
      "wrong-token",
      { code: "provider_timeout", retryable: true },
      new Date(claimedAt.getTime() + 1),
    )).rejects.toMatchObject({ code: "DISPATCH_LEASE_NOT_OWNED" });

    const failed = await harness.dispatcher.reportFailure(
      tenant.orgId,
      first!.jobId,
      first!.leaseToken,
      { code: "provider_timeout", retryable: true },
      new Date(claimedAt.getTime() + 2),
    );
    expect(failed.state).toBe("retry_wait");
    const secondAt = new Date(failed.nextEligibleAt!);
    await waitUntilDatabaseTime(harness, secondAt);
    const second = await harness.dispatcher.claimNext("worker.failure-owner-2", {
      now: secondAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(second).toMatchObject({ callId: call.id, attempt: 2 });

    const delayedReplay = await harness.dispatcher.reportFailure(
      tenant.orgId,
      first!.jobId,
      first!.leaseToken,
      { code: "provider_timeout", retryable: true },
      new Date(secondAt.getTime() + 1),
    );
    expect(delayedReplay).toEqual(failed);
    await expect(harness.sql`
      UPDATE call_dispatch_attempts
      SET state = 'cancelled', updated_at = now()
      WHERE id = ${first!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });

    await harness.dispatcher.cancelCall(
      tenant.orgId,
      call.id,
      { actorType: "system", reason: "test.failure_stale_token_cleanup" },
      new Date(secondAt.getTime() + 2),
    );
  });

  it("replays the max-attempt dead-letter outcome without duplicating terminal effects", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "dead-letter-replay");
    const call = await createWebCall(harness, tenant);
    // Cap the attempt budget so the retry backoff this test must really wait through (PostgreSQL
    // time is now authoritative for eligibility) stays short instead of exhausting all 8 default
    // attempts, whose exponential backoff would take minutes of real wall-clock time.
    await setPendingJobAttemptBudget(harness, call.id, 3);
    let now = new Date(Date.now() + 5_000);

    for (let expectedAttempt = 1; expectedAttempt < 3; expectedAttempt += 1) {
      const claim = await harness.dispatcher.claimNext(`worker.dead-letter-${expectedAttempt}`, {
        now,
        leaseMs: 30_000,
        candidateOrganizations: 1,
      });
      expect(claim).toMatchObject({ callId: call.id, attempt: expectedAttempt });
      const failed = await harness.dispatcher.reportFailure(
        tenant.orgId,
        claim!.jobId,
        claim!.leaseToken,
        { code: "provider_timeout", message: "retry budget failure", retryable: true },
        new Date(now.getTime() + 1),
      );
      expect(failed.state).toBe("retry_wait");
      now = new Date(failed.nextEligibleAt!);
      await waitUntilDatabaseTime(harness, now);
    }

    const finalClaim = await harness.dispatcher.claimNext("worker.dead-letter-3", {
      now,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(finalClaim).toMatchObject({ callId: call.id, attempt: 3 });
    const outcomes = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      harness!.dispatcher.reportFailure(
        tenant.orgId,
        finalClaim!.jobId,
        finalClaim!.leaseToken,
        { code: "provider_timeout", message: "retry budget failure", retryable: true },
        new Date(now.getTime() + index + 1),
      )));
    expect(outcomes).toEqual(Array.from({ length: 8 }, () => ({ state: "dead_letter" })));

    const state = await dispatcherState(harness, call.id);
    expect(state.call).toMatchObject({ status: "ended", ended_reason: "provider_timeout" });
    expect(state.job).toMatchObject({ state: "dead_letter", attempt_count: 3 });
    expect(state.attempts).toHaveLength(3);
    expect(state.attempts[2]).toMatchObject({ state: "dead_letter", failure_code: "provider_timeout" });
    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 0, actual: 0 });

    const facts = await harness.sql<{ dispatch_events: number; audits: number }[]>`
      SELECT
        (SELECT count(*)::int FROM outbox_events
          WHERE aggregate_id = ${call.id} AND event_type = 'call.dispatch.dead_lettered') AS dispatch_events,
        (SELECT count(*)::int FROM audit_events
          WHERE resource_id = ${call.id} AND action = 'call.dispatch.dead_lettered') AS audits
    `;
    expect(facts[0]).toEqual({ dispatch_events: 1, audits: 1 });
  });

  it("canonicalizes schedule-expired retry causality while preserving the reported payload", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "failure-schedule-cause");
    // Measured on the DATABASE clock, which is the one `create` judges `earliestAt` against.
    // The 100ms this used to allow was routinely gone before the request landed under load, so
    // a legitimately scheduled Call was refused as already past (422). The window between
    // earliest and latest stays 500ms because THAT is what this test is about -- a retry that
    // lands after the schedule expires.
    const claimedAt = new Date((await databaseNow(harness)).getTime() + 5_000);
    const call = await createScheduledCall(
      harness,
      tenant,
      claimedAt,
      new Date(claimedAt.getTime() + 500),
    );
    await waitUntilDatabaseTime(harness, claimedAt);
    const claim = await harness.dispatcher.claimNext("worker.failure-schedule-cause", {
      now: claimedAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);

    const payload = { code: "provider_timeout", message: "provider timed out", retryable: true };
    const outcome = await harness.dispatcher.reportFailure(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      payload,
      new Date(claimedAt.getTime() + 1),
    );
    expect(outcome).toEqual({ state: "dead_letter" });
    expect(await harness.dispatcher.reportFailure(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      payload,
      new Date(claimedAt.getTime() + 2),
    )).toEqual(outcome);

    const state = await dispatcherState(harness, call.id);
    expect(state.call).toMatchObject({ status: "ended", ended_reason: "schedule_window_expired" });
    expect(state.job).toMatchObject({
      state: "dead_letter",
      last_failure_code: "schedule_window_expired",
    });
    expect(state.attempts[0]).toMatchObject({
      state: "dead_letter",
      failure_code: "schedule_window_expired",
      reported_failure_code: "provider_timeout",
      reported_failure_message: "provider timed out",
      reported_retryable: true,
      failure_cause: "schedule_window_expired",
    });
  });

  it("rejects direct SQL rewriting of a committed retry decision", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "failure-sql-authority");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 5_000);
    const claim = await harness.dispatcher.claimNext("worker.failure-sql", {
      now: claimedAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);
    const outcome = await harness.dispatcher.reportFailure(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      { code: "provider_timeout", message: "authoritative failure", retryable: true },
      new Date(claimedAt.getTime() + 1),
    );
    expect(outcome.state).toBe("retry_wait");

    await expect(harness.sql`
      UPDATE call_dispatch_attempts
      SET failure_code = 'sql_forged', failure_message = 'forged attempt outcome', updated_at = now()
      WHERE id = ${claim!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`
      UPDATE call_dispatch_jobs
      SET last_failure_code = 'sql_forged',
          last_failure_message = 'forged job outcome',
          next_eligible_at = next_eligible_at + interval '1 hour',
          updated_at = now()
      WHERE id = ${claim!.jobId}
    `).rejects.toMatchObject({ code: "23514" });

    const state = await dispatcherState(harness, call.id);
    expect(state.job).toMatchObject({
      state: "retry_wait",
      last_failure_code: "provider_timeout",
      last_failure_message: "authoritative failure",
    });
    expect(state.job.next_eligible_at.toISOString()).toBe(outcome.nextEligibleAt);
    expect(state.attempts[0]).toMatchObject({
      state: "retry_wait",
      failure_code: "provider_timeout",
      failure_message: "authoritative failure",
    });
  });
});
