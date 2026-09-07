import { afterEach, describe, expect, it } from "vitest";
import {
  callDispatchJobs,
  callRuntimeResolutions,
  calls,
  organizationConcurrencyLimits,
  squads,
} from "../../src/common/db/schema.js";
import { and, eq, isNull } from "drizzle-orm";
import { seedSquads } from "../helpers/squad-fixtures.js";
import type { DispatcherHarness } from "../helpers/dispatcher-phase1b21.js";
import {
  allocationUsage,
  closeDispatcherHarness,
  createDispatcherHarness,
  createScheduledBatch,
  createScheduledCall,
  createTenant,
  createWebCall,
  dispatchJobIdFor,
  dispatcherState,
  publishAssistantV2,
  readJob,
  setConcurrencyLimit,
} from "../helpers/dispatcher-phase1b21.js";

async function databaseNow(harness: DispatcherHarness): Promise<Date> {
  const rows = await harness.sql<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  expect(rows).toHaveLength(1);
  return rows[0]!.now;
}

async function rebaseScheduledWindowsForOrg(
  harness: DispatcherHarness,
  orgId: string,
  earliestOffsetMs: number,
  latestOffsetMs: number,
): Promise<{ earliest: Date; latest: Date }> {
  const authorityNow = await databaseNow(harness);
  const earliest = new Date(authorityNow.getTime() + earliestOffsetMs);
  const latest = new Date(authorityNow.getTime() + latestOffsetMs);

  // Schedule request identity is immutable in production. Tests occasionally need to place an
  // already-created scheduled Call on a specific side of the PostgreSQL clock without sleeping.
  // Relax only that immutability trigger long enough to rebase the fixture, then restore it.
  try {
    await harness.sql.unsafe("ALTER TABLE calls DISABLE TRIGGER calls_identity_and_status_trigger");
    await harness.sql`
      UPDATE calls
      SET schedule_earliest_at = ${earliest.toISOString()},
          schedule_latest_at = ${latest.toISOString()},
          updated_at = clock_timestamp()
      WHERE org_id = ${orgId} AND status = 'scheduled'
    `;
  } finally {
    await harness.sql.unsafe("ALTER TABLE calls ENABLE TRIGGER calls_identity_and_status_trigger");
  }

  await harness.sql`
    UPDATE call_dispatch_jobs
    SET next_eligible_at = ${earliest.toISOString()}, updated_at = clock_timestamp()
    WHERE org_id = ${orgId} AND state = 'pending'
  `;
  return { earliest, latest };
}

describe.sequential("Phase 1B.2.1 dispatcher claim eligibility", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it("claims an immediate web Call and freezes the already-published runtime", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "eligible-web");
    const call = await createWebCall(harness, tenant);
    const resolutionBefore = await harness.db.db.select().from(callRuntimeResolutions)
      .where(eq(callRuntimeResolutions.callId, call.id));
    expect(resolutionBefore).toHaveLength(1);

    const claim = await harness.dispatcher.claimNext("worker.web-01", { now: new Date(Date.now() + 1_000) });
    expect(claim).toMatchObject({ callId: call.id, attempt: 1 });
    expect(claim!.runtime.assistantVersion).toBe("v1");
    const usage = await allocationUsage(harness, tenant.orgId);
    expect(usage).toMatchObject({ active_lease_count: 1, actual: 1 });
  });

  it("uses PostgreSQL time for schedule earliestAt instead of a caller-supplied future clock", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "earliest-boundary");
    const earliest = new Date(Date.now() + 3_600_000);
    const latest = new Date(earliest.getTime() + 60_000);
    const call = await createScheduledCall(harness, tenant, earliest, latest, { number: "+14155552101" });

    expect(await harness.dispatcher.claimNext("worker.earliest-before", { now: new Date(earliest.getTime() + 30_000) })).toBeNull();
    let state = await dispatcherState(harness, call.id);
    expect(state.call.status).toBe("scheduled");
    expect(state.resolutions).toHaveLength(0);
    expect(state.attempts).toHaveLength(0);
    expect(state.leases).toHaveLength(0);

    await rebaseScheduledWindowsForOrg(harness, tenant.orgId, -5_000, 60_000);
    const staleCallerNow = new Date((await databaseNow(harness)).getTime() - 3_600_000);
    const claim = await harness.dispatcher.claimNext("worker.earliest-open", { now: staleCallerNow });
    expect(claim?.callId).toBe(call.id);
  });

  it("uses PostgreSQL time for retry_wait nextEligibleAt instead of a caller-supplied future clock", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "retry-boundary");
    const call = await createWebCall(harness, tenant);
    const firstAt = new Date(Date.now() + 1_000);
    const first = await harness.dispatcher.claimNext("worker.retry-first", { now: firstAt, leaseMs: 30_000 });
    expect(first?.callId).toBe(call.id);
    const failed = await harness.dispatcher.reportFailure(
      tenant.orgId,
      first!.jobId,
      first!.leaseToken,
      { code: "transient", retryable: true },
      new Date(firstAt.getTime() + 1),
    );
    expect(failed.state).toBe("retry_wait");
    const next = new Date(failed.nextEligibleAt!);

    expect(await harness.dispatcher.claimNext("worker.retry-before", { now: new Date(next.getTime() + 3_600_000) })).toBeNull();
    await harness.sql`
      SELECT pg_sleep(GREATEST(EXTRACT(EPOCH FROM (${next.toISOString()}::timestamptz - clock_timestamp())), 0))
    `;
    const claim = await harness.dispatcher.claimNext("worker.retry-open", { now: new Date(0) });
    expect(claim).toMatchObject({ callId: call.id, attempt: 2 });
  });

  it("uses PostgreSQL time for latestAt and expires work before capacity despite a stale caller clock", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "latest-boundary");
    await setConcurrencyLimit(harness, tenant.orgId, 2);
    const base = new Date(Date.now() + 3_600_000);

    const beforeLatest = await createScheduledCall(harness, tenant, base, new Date(base.getTime() + 60_000), { number: "+14155552201" });
    await rebaseScheduledWindowsForOrg(harness, tenant.orgId, -5_000, 60_000);
    const beforeClaim = await harness.dispatcher.claimNext("worker.latest-before", { now: new Date(0) });
    expect(beforeClaim?.callId).toBe(beforeLatest.id);
    await harness.dispatcher.cancelCall(tenant.orgId, beforeLatest.id, { actorType: "system" });

    const expiredCall = await createScheduledCall(harness, tenant, base, new Date(base.getTime() + 60_000), { number: "+14155552203" });
    await rebaseScheduledWindowsForOrg(harness, tenant.orgId, -60_000, -5_000);
    const expired = await harness.dispatcher.claimNext("worker.latest-expired", { now: new Date(0) });
    expect(expired).toBeNull();
    const state = await dispatcherState(harness, expiredCall.id);
    expect(state.call.status).toBe("ended");
    expect(state.job.state).toBe("dead_letter");
    expect(state.job.last_failure_code).toBe("schedule_window_expired");
    expect(state.leases.filter((lease: any) => lease.released_at === null)).toHaveLength(0);
    expect(state.allocation.active_lease_count).toBe(0);
  });

  it("orders identical timestamps deterministically by job id after effective eligibility and createdAt", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "stable-order");
    const earliest = new Date(Date.now() + 3_600_000);
    const latest = new Date(earliest.getTime() + 60_000);
    const batch = await createScheduledBatch(harness, tenant, earliest, latest, 3);
    const rows = await harness.sql<{ call_id: string; id: string; created_at: Date; next_eligible_at: Date }[]>`
      SELECT call_id, id, created_at, next_eligible_at
      FROM call_dispatch_jobs
      WHERE org_id = ${tenant.orgId}
      ORDER BY next_eligible_at ASC, created_at ASC, id ASC
    `;
    expect(new Set(rows.map((row) => row.created_at.toISOString())).size).toBe(1);
    expect(new Set(rows.map((row) => row.next_eligible_at.toISOString())).size).toBe(1);

    await rebaseScheduledWindowsForOrg(harness, tenant.orgId, -5_000, 60_000);
    const expected = rows.map((row) => row.call_id);
    const actual: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const claim = await harness.dispatcher.claimNext(`worker.order-${index}`, { now: new Date(0) });
      expect(claim).toBeTruthy();
      actual.push(claim!.callId);
      await harness.dispatcher.cancelCall(tenant.orgId, claim!.callId, { actorType: "system" });
    }
    expect(actual).toEqual(expected);
  });

  it("rejects direct SQL premature nextEligibleAt and independently keeps a corrupted scheduled Call unclaimable", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "sql-premature");
    const earliest = new Date(Date.now() + 3_600_000);
    const latest = new Date(earliest.getTime() + 60_000);
    const call = await createScheduledCall(harness, tenant, earliest, latest, { number: "+14155552301" });
    const jobId = await dispatchJobIdFor(harness, call.id);
    const premature = new Date(earliest.getTime() - 30_000).toISOString();

    await expect(harness.sql`
      UPDATE call_dispatch_jobs SET next_eligible_at = ${premature} WHERE id = ${jobId}
    `).rejects.toMatchObject({ code: "23514" });

    // Prove the service does not merely trust that trigger. Temporarily disable the one job
    // identity trigger, inject the hostile timestamp, restore the trigger immediately, then claim.
    // This is deliberately isolated in a fresh per-test database and restored in finally.
    try {
      await harness.sql.unsafe("ALTER TABLE call_dispatch_jobs DISABLE TRIGGER call_dispatch_jobs_identity_trigger");
      await harness.sql`
        UPDATE call_dispatch_jobs SET next_eligible_at = ${premature}, updated_at = now() WHERE id = ${jobId}
      `;
    } finally {
      await harness.sql.unsafe("ALTER TABLE call_dispatch_jobs ENABLE TRIGGER call_dispatch_jobs_identity_trigger");
    }

    expect(await harness.dispatcher.claimNext("worker.sql-premature", { now: new Date(earliest.getTime() - 1) })).toBeNull();
    const state = await dispatcherState(harness, call.id);
    expect(state.call.status).toBe("scheduled");
    expect(state.attempts).toHaveLength(0);
    expect(state.leases).toHaveLength(0);
    expect(state.resolutions).toHaveLength(0);
  });

  it("freezes CURRENT Assistant at admission while preserving an explicit historical pin", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "assistant-freeze");
    const earliest = new Date(Date.now() + 3_600_000);
    const latest = new Date(earliest.getTime() + 60_000);
    const currentCall = await createScheduledCall(harness, tenant, earliest, latest, { number: "+14155552401" });
    const pinnedCall = await createScheduledCall(harness, tenant, earliest, latest, { assistantVersion: "v1", number: "+14155552402" });

    await publishAssistantV2(harness, tenant);
    const privateV3 = await harness.app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${tenant.assistantId}`,
      headers: { cookie: tenant.cookie, "if-match": tenant.assistantEtag },
      payload: { name: "private-v3-must-not-execute" },
    });
    expect(privateV3.statusCode).toBe(200);
    await rebaseScheduledWindowsForOrg(harness, tenant.orgId, -5_000, 60_000);
    const first = await harness.dispatcher.claimNext("worker.current-freeze", { now: new Date(0) });
    const second = await harness.dispatcher.claimNext("worker.pin-freeze", { now: new Date(0) });
    const byCall = new Map([[first!.callId, first!], [second!.callId, second!]]);
    expect(byCall.get(currentCall.id)?.runtime.assistantVersion).toBe("v2");
    expect(byCall.get(pinnedCall.id)?.runtime.assistantVersion).toBe("v1");
  });


  it("freezes Tool Latest at admission while an Assistant-pinned Tool remains on its exact published version", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "tool-freeze");

    const createTool = async (name: string) => {
      const created = await harness!.app.getHttpAdapter().getInstance().inject({
        method: "POST", url: "/dashboard/v1/tools", headers: { cookie: tenant.cookie }, payload: { name, apiType: "function" },
      });
      expect(created.statusCode).toBe(201);
      const tool = JSON.parse(created.body) as any;
      const published = await harness!.app.getHttpAdapter().getInstance().inject({
        method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
        headers: { cookie: tenant.cookie, "if-match": created.headers.etag as string }, payload: {},
      });
      expect(published.statusCode).toBe(200);
      return { tool, published };
    };
    const latest = await createTool("phase1b21_latest_tool");
    const pinned = await createTool("phase1b21_pinned_tool");
    const pinnedHistory = await harness.app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${pinned.tool.id}/versions`, headers: { cookie: tenant.cookie },
    });
    const pinnedV1Id = (JSON.parse(pinnedHistory.body) as any[]).find((version) => version.label === "v1")!.id as string;

    const bindings = await harness.app.getHttpAdapter().getInstance().inject({
      method: "PUT", url: `/dashboard/v1/assistants/${tenant.assistantId}/tool-bindings`,
      headers: { cookie: tenant.cookie, "if-match": tenant.assistantEtag },
      payload: { bindings: [
        { toolId: latest.tool.id, versionMode: "latest", toolVersionId: null },
        { toolId: pinned.tool.id, versionMode: "pinned", toolVersionId: pinnedV1Id },
      ] },
    });
    expect(bindings.statusCode).toBe(200);
    const assistantV2 = await harness.app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${tenant.assistantId}/publish`,
      headers: { cookie: tenant.cookie, "if-match": bindings.headers.etag as string }, payload: {},
    });
    expect(assistantV2.statusCode).toBe(200);
    tenant.assistantEtag = assistantV2.headers.etag as string;

    const earliest = new Date(Date.now() + 3_600_000);
    const call = await createScheduledCall(harness, tenant, earliest, new Date(earliest.getTime() + 60_000), {
      assistantVersion: "v2", number: "+14155552601",
    });

    let latestV2Etag = "";
    for (const target of [latest, pinned]) {
      const draft = await harness.app.getHttpAdapter().getInstance().inject({
        method: "PATCH", url: `/dashboard/v1/tools/${target.tool.id}`,
        headers: { cookie: tenant.cookie, "if-match": target.published.headers.etag as string },
        payload: { description: `published-v2-${target.tool.id}` },
      });
      expect(draft.statusCode).toBe(200);
      const publish = await harness.app.getHttpAdapter().getInstance().inject({
        method: "POST", url: `/dashboard/v1/tools/${target.tool.id}/publish`,
        headers: { cookie: tenant.cookie, "if-match": draft.headers.etag as string }, payload: {},
      });
      expect(publish.statusCode).toBe(200);
      if (target.tool.id === latest.tool.id) latestV2Etag = publish.headers.etag as string;
    }
    const privateLatestV3 = await harness.app.getHttpAdapter().getInstance().inject({
      method: "PATCH", url: `/dashboard/v1/tools/${latest.tool.id}`,
      headers: { cookie: tenant.cookie, "if-match": latestV2Etag },
      payload: { description: "private latest v3 must not execute" },
    });
    expect(privateLatestV3.statusCode).toBe(200);

    await rebaseScheduledWindowsForOrg(harness, tenant.orgId, -5_000, 60_000);
    const claim = await harness.dispatcher.claimNext("worker.tool-freeze", { now: new Date(0) });
    expect(claim?.callId).toBe(call.id);
    const byTool = new Map(claim!.runtime.toolVersions.map((tool) => [tool.toolId, tool]));
    expect(byTool.get(latest.tool.id)?.toolVersion).toBe("v2");
    expect(byTool.get(pinned.tool.id)?.toolVersion).toBe("v1");
    expect(byTool.get(pinned.tool.id)?.toolVersionId).toBe(pinnedV1Id);

    // How each version was CHOSEN, not just which one won. Latest resolved to v2 at admission and
    // must not read as though v2 had been pinned; the pinned binding records the label it asked
    // for. Without this an investigator cannot tell a floating reference from a frozen one after
    // the Tool has moved on.
    expect(byTool.get(latest.tool.id)?.selectionMode).toBe("latest");
    expect(byTool.get(latest.tool.id)?.requestedVersion).toBeUndefined();
    expect(byTool.get(pinned.tool.id)?.selectionMode).toBe("pinned");
    expect(byTool.get(pinned.tool.id)?.requestedVersion).toBe("v1");
    expect(byTool.get(latest.tool.id)?.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(byTool.get(pinned.tool.id)?.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(byTool.get(latest.tool.id)?.configHash).not.toBe(byTool.get(pinned.tool.id)?.configHash);
  });

  it("preserves saved Squad identity through dispatcher admission and historical Squad soft deletion", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "squad-regression");
    const squadId = "sqd_phase1b21_dispatch";
    await seedSquads(harness.db, [{
      id: squadId, orgId: tenant.orgId, name: "Phase 1B.2.1 Historical Squad",
      entryAssistantId: tenant.assistantId,
    }]);
    const created = await harness.app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: tenant.cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    expect(created.statusCode).toBe(201);
    const call = JSON.parse(created.body) as any;
    expect(call).toMatchObject({ squadId, assistantId: tenant.assistantId });

    await harness.db.db.update(squads).set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(eq(squads.id, squadId));
    const claim = await harness.dispatcher.claimNext("worker.squad-history", { now: new Date(Date.now() + 5_000) });
    expect(claim?.callId).toBe(call.id);
    expect(claim?.runtime.assistantVersion).toBe("v1");

    const state = await dispatcherState(harness, call.id);
    expect(state.call.target_kind).toBe("squad");
    expect(state.call.squad_id).toBe(squadId);
    expect(state.call.assistant_id).toBe(tenant.assistantId);
  });

  it("never returns ended/cancelled work and terminal jobs cannot regain an active admission", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "terminal-eligibility");
    const call = await createWebCall(harness, tenant);
    await harness.dispatcher.cancelCall(tenant.orgId, call.id, { actorType: "system" }, new Date(Date.now() + 1_000));
    expect(await harness.dispatcher.claimNext("worker.after-cancel", { now: new Date(Date.now() + 2_000) })).toBeNull();

    const state = await dispatcherState(harness, call.id);
    expect(state.call.status).toBe("ended");
    expect(state.job.state).toBe("cancelled");
    expect(state.leases.filter((lease: any) => lease.released_at === null)).toHaveLength(0);
  });

  it("does not allow a scheduled runtime snapshot to persist before admission", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "pre-resolution");
    const earliest = new Date(Date.now() + 3_600_000);
    const latest = new Date(earliest.getTime() + 60_000);
    const call = await createScheduledCall(harness, tenant, earliest, latest, { number: "+14155552501" });
    const published = await harness.sql<{ id: string; label: string }[]>`
      SELECT v.id, v.label
      FROM assistants a
      JOIN assistant_versions v ON v.id = a.published_version_id
      WHERE a.id = ${tenant.assistantId}
    `;

    await expect(harness.sql.begin(async (tx) => {
      await tx`
        INSERT INTO call_runtime_resolutions (
          id, org_id, call_id, assistant_id, assistant_version_id, assistant_version_label,
          selected_by, tool_versions, warnings, resolved_at, created_at
        ) VALUES (
          'callrr_phase1b21_premature', ${tenant.orgId}, ${call.id}, ${tenant.assistantId},
          ${published[0]!.id}, ${published[0]!.label}, 'current', '[]'::jsonb, '[]'::jsonb, now(), now()
        )
      `;
    })).rejects.toMatchObject({ code: "23514" });

    const state = await dispatcherState(harness, call.id);
    expect(state.resolutions).toHaveLength(0);
  });

  it("keeps subscription limit metadata sourced from the same authoritative capacity row", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "subscription-capacity");
    await setConcurrencyLimit(harness, tenant.orgId, 1);
    const firstCall = await createWebCall(harness, tenant);
    const claim = await harness.dispatcher.claimNext("worker.subscription-capacity", { now: new Date(Date.now() + 1_000) });
    expect(claim?.callId).toBe(firstCall.id);

    const [allocation] = await harness.db.db.select().from(organizationConcurrencyLimits)
      .where(eq(organizationConcurrencyLimits.orgId, tenant.orgId));
    expect(allocation).toMatchObject({ concurrencyLimit: 1, activeLeaseCount: 1 });

    const secondCall = await createWebCall(harness, tenant);
    const [storedSecond] = await harness.db.db.select().from(calls).where(and(eq(calls.id, secondCall.id), isNull(calls.endedAt)));
    expect(storedSecond).toBeTruthy();
    expect(secondCall.subscriptionLimits).toMatchObject({
      concurrencyBlocked: true,
      concurrencyLimit: 1,
      remainingConcurrentCalls: 0,
    });

    const job = await readJob(harness, secondCall.id);
    expect(job.state).toBe("pending");
    expect(await harness.dispatcher.claimNext("worker.subscription-blocked", { now: new Date(Date.now() + 2_000) })).toBeNull();
  });
});
