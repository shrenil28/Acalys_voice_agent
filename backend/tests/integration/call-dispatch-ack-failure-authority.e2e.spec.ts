import { afterEach, describe, expect, it } from "vitest";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  allocationUsage,
  closeDispatcherHarness,
  createDispatcherHarness,
  createTenant,
  createWebCall,
  dispatcherState,
  setConcurrencyLimit,
} from "../helpers/dispatcher-phase1b21.js";

describe.sequential("Phase 1B.2.2 dispatch acknowledgement versus failure authority", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it("rejects failure after acknowledgement and retains runtime capacity", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "ack-before-failure");
    await setConcurrencyLimit(harness, tenant.orgId, 1);
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 5_000);
    const claim = await harness.dispatcher.claimNext("worker.ack-before-failure", {
      now: claimedAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);

    await expect(harness.dispatcher.acknowledgeDispatched(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      "provider-ack-before-failure",
      new Date(claimedAt.getTime() + 1),
    )).resolves.toEqual({
      state: "dispatched",
      providerDispatchId: "provider-ack-before-failure",
    });
    await expect(harness.dispatcher.reportFailure(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      { code: "provider_timeout", message: "late pre-dispatch failure", retryable: true },
      new Date(claimedAt.getTime() + 2),
    )).rejects.toMatchObject({ code: "DISPATCH_ALREADY_DISPATCHED" });

    const state = await dispatcherState(harness, call.id);
    expect(state.job).toMatchObject({ state: "dispatched", last_failure_code: null });
    expect(state.attempts).toHaveLength(1);
    expect(state.attempts[0]).toMatchObject({
      state: "dispatched",
      provider_dispatch_id: "provider-ack-before-failure",
      failure_code: null,
    });
    expect(state.leases).toHaveLength(1);
    expect(state.leases[0].released_at).toBeNull();
    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 1, actual: 1 });

    const effects = await harness.sql<{ acknowledged: number; failure: number }[]>`
      SELECT
        count(*) FILTER (WHERE event_type = 'call.dispatch.acknowledged')::int AS acknowledged,
        count(*) FILTER (WHERE event_type IN ('call.dispatch.retry_scheduled', 'call.dispatch.dead_lettered'))::int AS failure
      FROM outbox_events
      WHERE aggregate_id = ${call.id}
    `;
    expect(effects[0]).toEqual({ acknowledged: 1, failure: 0 });

    await harness.dispatcher.cancelCall(
      tenant.orgId,
      call.id,
      { actorType: "system", reason: "test.ack_before_failure_cleanup" },
      new Date(claimedAt.getTime() + 3),
    );
  });

  it("commits exactly one winner in an acknowledgement versus failure race without duplicating capacity", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "ack-failure-race");
    await setConcurrencyLimit(harness, tenant.orgId, 1);

    for (let index = 0; index < 8; index += 1) {
      const call = await createWebCall(harness, tenant);
      const claimedAt = new Date(Date.now() + 5_000 + index);
      const claim = await harness.dispatcher.claimNext(`worker.ack-failure-race-${index}`, {
        now: claimedAt,
        leaseMs: 30_000,
        candidateOrganizations: 1,
      });
      expect(claim?.callId).toBe(call.id);
      const decisionAt = new Date(claimedAt.getTime() + 1);

      const [acknowledgement, failure] = await Promise.allSettled([
        harness.dispatcher.acknowledgeDispatched(
          tenant.orgId,
          claim!.jobId,
          claim!.leaseToken,
          `provider-race-${index}`,
          decisionAt,
        ),
        harness.dispatcher.reportFailure(
          tenant.orgId,
          claim!.jobId,
          claim!.leaseToken,
          { code: "provider_timeout", message: "racing failure", retryable: true },
          decisionAt,
        ),
      ]);

      expect([acknowledgement, failure].filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const state = await dispatcherState(harness, call.id);
      expect(state.attempts).toHaveLength(1);
      expect(state.leases).toHaveLength(1);
      expect(["dispatched", "retry_wait"]).toContain(state.job.state);
      expect(state.attempts[0].state).toBe(state.job.state);

      const usage = await allocationUsage(harness, tenant.orgId);
      expect(usage.active_lease_count).toBe(usage.actual);
      expect(usage.actual).toBeLessThanOrEqual(1);
      if (state.job.state === "dispatched") {
        expect(acknowledgement.status).toBe("fulfilled");
        expect(failure).toMatchObject({ status: "rejected", reason: { code: "DISPATCH_ALREADY_DISPATCHED" } });
        expect(state.leases[0].released_at).toBeNull();
        expect(usage.actual).toBe(1);
      } else {
        expect(failure.status).toBe("fulfilled");
        expect(acknowledgement).toMatchObject({ status: "rejected", reason: { code: "DISPATCH_LEASE_STALE" } });
        expect(state.leases[0].released_at).not.toBeNull();
        expect(usage.actual).toBe(0);
      }

      const effects = await harness.sql<{ count: number }[]>`
        SELECT count(*)::int AS count
        FROM outbox_events
        WHERE aggregate_id = ${call.id}
          AND event_type IN ('call.dispatch.acknowledged', 'call.dispatch.retry_scheduled')
      `;
      expect(effects[0]?.count).toBe(1);

      await harness.dispatcher.cancelCall(
        tenant.orgId,
        call.id,
        { actorType: "system", reason: "test.ack_failure_race_cleanup" },
        new Date(claimedAt.getTime() + 2),
      );
      expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 0, actual: 0 });
    }
  });

  it("rejects a coherent direct-SQL dispatched to retry-wait forgery", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "sql-dispatched-retry");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 5_000);
    const claim = await harness.dispatcher.claimNext("worker.sql-dispatched-retry", {
      now: claimedAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);
    await harness.dispatcher.acknowledgeDispatched(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      "provider-sql-dispatched-retry",
      new Date(claimedAt.getTime() + 1),
    );

    const forgedAt = new Date(claimedAt.getTime() + 2);
    const forgedRetryAt = new Date(forgedAt.getTime() + 30_000);
    await expect(harness.sql.begin(async (sql) => {
      await sql`
        UPDATE call_concurrency_leases
        SET released_at = ${forgedAt.toISOString()},
            release_reason = 'failure:sql_forced_retry',
            updated_at = ${forgedAt.toISOString()}
        WHERE attempt_id = ${claim!.attemptId}
      `;
      await sql`
        UPDATE call_dispatch_attempts
        SET state = 'retry_wait',
            failure_code = 'sql_forced_retry',
            failure_message = 'forged retry after provider acknowledgement',
            reported_failure_code = 'sql_forced_retry',
            reported_failure_message = 'forged retry after provider acknowledgement',
            reported_retryable = true,
            failure_cause = 'worker_retryable',
            retry_next_eligible_at = ${forgedRetryAt.toISOString()},
            completed_at = ${forgedAt.toISOString()},
            updated_at = ${forgedAt.toISOString()}
        WHERE id = ${claim!.attemptId}
      `;
      await sql`
        UPDATE call_dispatch_jobs
        SET state = 'retry_wait',
            next_eligible_at = ${forgedRetryAt.toISOString()},
            last_failure_code = 'sql_forced_retry',
            last_failure_message = 'forged retry after provider acknowledgement',
            updated_at = ${forgedAt.toISOString()}
        WHERE id = ${claim!.jobId}
      `;
    })).rejects.toMatchObject({ code: "23514" });

    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("dispatched");
    expect(state.attempts[0].state).toBe("dispatched");
    expect(state.leases[0].released_at).toBeNull();
    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 1, actual: 1 });

    await harness.dispatcher.cancelCall(
      tenant.orgId,
      call.id,
      { actorType: "system", reason: "test.sql_dispatched_retry_cleanup" },
      new Date(claimedAt.getTime() + 3),
    );
  });

  it("rejects a coherent direct-SQL dispatched to dead-letter forgery", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "sql-dispatched-dead-letter");
    const call = await createWebCall(harness, tenant);
    const claimedAt = new Date(Date.now() + 5_000);
    const claim = await harness.dispatcher.claimNext("worker.sql-dispatched-dead-letter", {
      now: claimedAt,
      leaseMs: 30_000,
      candidateOrganizations: 1,
    });
    expect(claim?.callId).toBe(call.id);
    await harness.dispatcher.acknowledgeDispatched(
      tenant.orgId,
      claim!.jobId,
      claim!.leaseToken,
      "provider-sql-dispatched-dead-letter",
      new Date(claimedAt.getTime() + 1),
    );

    const forgedAt = new Date(claimedAt.getTime() + 2);
    await expect(harness.sql.begin(async (sql) => {
      await sql`
        UPDATE call_concurrency_leases
        SET released_at = ${forgedAt.toISOString()},
            release_reason = 'failure:sql_forced_dead_letter',
            updated_at = ${forgedAt.toISOString()}
        WHERE attempt_id = ${claim!.attemptId}
      `;
      await sql`
        UPDATE call_dispatch_attempts
        SET state = 'dead_letter',
            failure_code = 'sql_forced_dead_letter',
            failure_message = 'forged dead letter after provider acknowledgement',
            reported_failure_code = 'sql_forced_dead_letter',
            reported_failure_message = 'forged dead letter after provider acknowledgement',
            reported_retryable = false,
            failure_cause = 'worker_non_retryable',
            retry_next_eligible_at = NULL,
            completed_at = ${forgedAt.toISOString()},
            updated_at = ${forgedAt.toISOString()}
        WHERE id = ${claim!.attemptId}
      `;
      await sql`
        UPDATE call_dispatch_jobs
        SET state = 'dead_letter',
            last_failure_code = 'sql_forced_dead_letter',
            last_failure_message = 'forged dead letter after provider acknowledgement',
            dead_lettered_at = ${forgedAt.toISOString()},
            updated_at = ${forgedAt.toISOString()}
        WHERE id = ${claim!.jobId}
      `;
      await sql`
        UPDATE calls
        SET status = 'ended',
            ended_reason = 'sql_forced_dead_letter',
            ended_at = ${forgedAt.toISOString()},
            updated_at = ${forgedAt.toISOString()}
        WHERE id = ${call.id}
      `;
      await sql`
        INSERT INTO call_state_transitions (
          id, org_id, call_id, sequence, from_status, to_status,
          reason, actor_type, metadata, created_at
        )
        SELECT ${`cst_sql_dead_letter_${call.id}`}, org_id, id,
          (SELECT max(sequence) + 1 FROM call_state_transitions WHERE call_id = ${call.id}),
          'queued', 'ended', 'dispatch.dead_letter', 'system', '{}'::jsonb, ${forgedAt.toISOString()}
        FROM calls
        WHERE id = ${call.id}
      `;
    })).rejects.toMatchObject({ code: "23514" });

    const state = await dispatcherState(harness, call.id);
    expect(state.call.status).toBe("queued");
    expect(state.job.state).toBe("dispatched");
    expect(state.attempts[0].state).toBe("dispatched");
    expect(state.leases[0].released_at).toBeNull();
    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 1, actual: 1 });

    await harness.dispatcher.cancelCall(
      tenant.orgId,
      call.id,
      { actorType: "system", reason: "test.sql_dispatched_dead_letter_cleanup" },
      new Date(claimedAt.getTime() + 3),
    );
  });
});
