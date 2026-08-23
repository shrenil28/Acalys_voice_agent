import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  callDispatchJobs,
  callRuntimeResolutions,
  calls,
  phoneNumbers,
  squads,
} from "../../src/common/db/schema.js";
import { CallDispatcherService } from "../../src/modules/calls/call-dispatcher.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

async function signup(app: NestFastifyApplication, email: string, organizationName: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

async function createAssistant(app: NestFastifyApplication, cookie: string, name: string, advanced?: Record<string, unknown>) {
  const created = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/assistants",
    headers: { cookie },
    payload: { name, ...(advanced ? { advanced } : {}) },
  });
  expect(created.statusCode).toBe(201);
  const assistant = json<any>(created);
  const published = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: `/dashboard/v1/assistants/${assistant.id}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string },
    payload: {},
  });
  expect(published.statusCode).toBe(200);
  return { assistant, published };
}

async function createWeb(app: NestFastifyApplication, cookie: string, target: { assistantId?: string; squadId?: string }) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/calls",
    headers: { cookie },
    payload: { transport: { type: "web" }, ...target },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

async function createOutbound(
  app: NestFastifyApplication,
  cookie: string,
  assistantId: string,
  phoneNumberId: string,
  number: string,
  schedulePlan?: { earliestAt: string; latestAt?: string },
  assistantVersion?: string,
) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/calls",
    headers: { cookie },
    payload: {
      assistantId,
      phoneNumberId,
      customer: { number },
      ...(schedulePlan ? { schedulePlan } : {}),
      ...(assistantVersion ? { assistantVersion } : {}),
    },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

async function createScheduledBatch(
  app: NestFastifyApplication,
  cookie: string,
  assistantId: string,
  phoneNumberId: string,
  numbers: string[],
  earliestAt: Date,
) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/calls",
    headers: { cookie },
    payload: {
      assistantId,
      phoneNumberId,
      customers: numbers.map((number) => ({ number })),
      schedulePlan: {
        earliestAt: earliestAt.toISOString(),
        latestAt: new Date(earliestAt.getTime() + 60 * 60_000).toISOString(),
      },
    },
  });
  expect(response.statusCode).toBe(201);
  return json<any[]>(response);
}

async function createTool(app: NestFastifyApplication, cookie: string, name: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/tools", headers: { cookie }, payload: { name, apiType: "function" },
  });
  expect(response.statusCode).toBe(201);
  return response;
}

async function publishTool(app: NestFastifyApplication, cookie: string, toolId: string, etag: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: `/dashboard/v1/tools/${toolId}/publish`, headers: { cookie, "if-match": etag }, payload: {},
  });
  expect(response.statusCode).toBe(200);
  return response;
}

async function patchTool(app: NestFastifyApplication, cookie: string, toolId: string, etag: string, description: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "PATCH", url: `/dashboard/v1/tools/${toolId}`, headers: { cookie, "if-match": etag }, payload: { description },
  });
  expect(response.statusCode).toBe(200);
  return response;
}

async function toolVersionId(app: NestFastifyApplication, cookie: string, toolId: string, label: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "GET", url: `/dashboard/v1/tools/${toolId}/versions`, headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
  const version = json<any[]>(response).find((row) => row.label === label);
  expect(version).toBeTruthy();
  return version.id as string;
}

async function replaceBindings(app: NestFastifyApplication, cookie: string, assistantId: string, etag: string, bindings: unknown[]) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "PUT",
    url: `/dashboard/v1/assistants/${assistantId}/tool-bindings`,
    headers: { cookie, "if-match": etag },
    payload: { bindings },
  });
  expect(response.statusCode).toBe(200);
  return response;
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

describe.sequential("Phase 1B.2.1 dispatch eligibility and runtime admission", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let dispatcher: CallDispatcherService;
  let cookie = "";
  let orgId = "";
  let assistantId = "";
  const phoneNumberId = "pn_claim_eligibility";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    dispatcher = app.get(CallDispatcherService);
    const owner = await signup(app, "claim-eligibility@example.com", "Claim Eligibility Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    assistantId = (await createAssistant(app, cookie, "Eligibility Assistant")).assistant.id;
    await db.db.insert(phoneNumbers).values({
      id: phoneNumberId,
      orgId,
      provider: "test-provider-neutral",
      number: "+14155554000",
      name: "Claim eligibility number",
    });
  });

  afterAll(async () => { await app?.close(); });

  it("claims immediate web and outbound work but never manufactures inbound work", async () => {
    const web = await createWeb(app, cookie, { assistantId });
    const outbound = await createOutbound(app, cookie, assistantId, phoneNumberId, "+14155554001");
    const now = new Date(Date.now() + 2_000);
    const claims = [
      await dispatcher.claimNext("worker-eligibility-web", { now }),
      await dispatcher.claimNext("worker-eligibility-outbound", { now: new Date(now.getTime() + 1) }),
    ];
    expect(new Set(claims.map((claim) => claim?.callId))).toEqual(new Set([web.id, outbound.id]));

    const inboundCallId = "call_inbound_dispatch_tamper";
    await db.client.begin(async (tx) => {
      await tx`
        INSERT INTO calls (
          id, org_id, created_by_actor_type, type, status, assistant_id, target_kind,
          customer, assistant_overrides, cost_micros, created_at, updated_at
        ) VALUES (
          ${inboundCallId}, ${orgId}, 'system', 'inboundPhoneCall', 'scheduled', ${assistantId}, 'assistant',
          ${JSON.stringify({ number: "+14155554002" })}::jsonb, '{}'::jsonb, 0, now(), now()
        )
      `;
      await tx`
        INSERT INTO call_state_transitions (
          id, org_id, call_id, sequence, from_status, to_status, reason, actor_type, created_at
        ) VALUES (
          'callst_inbound_dispatch_tamper', ${orgId}, ${inboundCallId}, 1, NULL, 'scheduled',
          'test.fixture', 'system', now()
        )
      `;
    });
    await expect(db.client`
      INSERT INTO call_dispatch_jobs (
        id, org_id, call_id, state, next_eligible_at, attempt_count, max_attempts,
        provider_idempotency_key, created_at, updated_at
      ) VALUES (
        'calldj_inbound_tamper', ${orgId}, ${inboundCallId}, 'pending', now(), 0, 8,
        'transport-idem-inbound-tamper', now(), now()
      )
    `).rejects.toMatchObject({ code: "23514" });
    await db.client`DELETE FROM calls WHERE id = ${inboundCallId}`;

    for (const claim of claims) await cancelOpen(dispatcher, db, orgId, claim!.callId, new Date(now.getTime() + 10));
  });

  it("treats Call schedule_earliest_at as authoritative even against direct SQL job tampering", async () => {
    const earliestAt = new Date(Date.now() + 30 * 60_000);
    const latestAt = new Date(earliestAt.getTime() + 30 * 60_000);
    const scheduled = await createOutbound(app, cookie, assistantId, phoneNumberId, "+14155554003", {
      earliestAt: earliestAt.toISOString(), latestAt: latestAt.toISOString(),
    });
    const job = await jobFor(db, scheduled.id);

    expect(await dispatcher.claimNext("worker-before-earliest", { now: new Date(earliestAt.getTime() - 1) })).toBeNull();
    await expect(db.client`
      UPDATE call_dispatch_jobs
      SET next_eligible_at = ${new Date(earliestAt.getTime() - 60_000).toISOString()}, updated_at = now()
      WHERE id = ${job.id}
    `).rejects.toMatchObject({ code: "23514" });

    const unchanged = await jobFor(db, scheduled.id);
    expect(unchanged.nextEligibleAt.toISOString()).toBe(earliestAt.toISOString());
    const atBoundary = await dispatcher.claimNext("worker-at-earliest", { now: earliestAt });
    expect(atBoundary?.callId).toBe(scheduled.id);
    await cancelOpen(dispatcher, db, orgId, scheduled.id, new Date(earliestAt.getTime() + 1));
  });

  it("honors retry_wait nextEligibleAt before and exactly at its boundary", async () => {
    const call = await createWeb(app, cookie, { assistantId });
    const now = new Date(Date.now() + 2_000);
    const first = await dispatcher.claimNext("worker-retry-boundary-a", { now, leaseMs: 5_000 });
    expect(first?.callId).toBe(call.id);
    const failed = await dispatcher.reportFailure(
      orgId,
      first!.jobId,
      first!.leaseToken,
      { code: "transient", retryable: true },
      new Date(now.getTime() + 1),
    );
    expect(failed.state).toBe("retry_wait");
    const boundary = new Date(failed.nextEligibleAt!);
    expect(await dispatcher.claimNext("worker-retry-too-early", { now: new Date(boundary.getTime() - 1) })).toBeNull();
    const second = await dispatcher.claimNext("worker-retry-exact", { now: boundary, leaseMs: 5_000 });
    expect(second?.callId).toBe(call.id);
    expect(second?.attempt).toBe(2);
    expect(second?.providerIdempotencyKey).toBe(first?.providerIdempotencyKey);
    await cancelOpen(dispatcher, db, orgId, call.id, new Date(boundary.getTime() + 1));
  });

  it("uses an inclusive latestAt boundary and dead-letters strictly expired schedules before capacity admission", async () => {
    const earliest = new Date(Date.now() + 40 * 60_000);
    const beforeLatest = new Date(earliest.getTime() + 10_000);
    const exactLatest = new Date(earliest.getTime() + 20_000);
    const afterLatest = new Date(earliest.getTime() + 30_000);

    const before = await createOutbound(app, cookie, assistantId, phoneNumberId, "+14155554004", {
      earliestAt: earliest.toISOString(), latestAt: beforeLatest.toISOString(),
    });
    const exact = await createOutbound(app, cookie, assistantId, phoneNumberId, "+14155554005", {
      earliestAt: earliest.toISOString(), latestAt: exactLatest.toISOString(),
    });
    const expired = await createOutbound(app, cookie, assistantId, phoneNumberId, "+14155554006", {
      earliestAt: earliest.toISOString(), latestAt: new Date(afterLatest.getTime() - 1).toISOString(),
    });

    const claimBefore = await dispatcher.claimNext("worker-latest-before", { now: new Date(beforeLatest.getTime() - 1) });
    expect(claimBefore?.callId).toBe(before.id);
    await cancelOpen(dispatcher, db, orgId, before.id, beforeLatest);

    const claimExact = await dispatcher.claimNext("worker-latest-exact", { now: exactLatest });
    expect(claimExact?.callId).toBe(exact.id);
    await cancelOpen(dispatcher, db, orgId, exact.id, new Date(exactLatest.getTime() + 1));

    const leasesBefore = await db.client`SELECT count(*)::int AS count FROM call_concurrency_leases WHERE org_id = ${orgId} AND released_at IS NULL`;
    const result = await dispatcher.claimNext("worker-latest-expired", { now: afterLatest });
    expect(result).toBeNull();
    const leasesAfter = await db.client`SELECT count(*)::int AS count FROM call_concurrency_leases WHERE org_id = ${orgId} AND released_at IS NULL`;
    expect(leasesAfter[0]?.count).toBe(leasesBefore[0]?.count);
    const [storedCall] = await db.db.select().from(calls).where(eq(calls.id, expired.id)).limit(1);
    const storedJob = await jobFor(db, expired.id);
    expect(storedCall?.status).toBe("ended");
    expect(storedCall?.endedReason).toBe("schedule_window_expired");
    expect(storedJob.state).toBe("dead_letter");
  });

  it("dead-letters expired scheduled work even while the organization is saturated", async () => {
    await db.client`UPDATE organization_concurrency_limits SET concurrency_limit = 1 WHERE org_id = ${orgId}`;
    const held = await createWeb(app, cookie, { assistantId });
    const now = new Date(Date.now() + 2_000);
    const heldClaim = await dispatcher.claimNext("worker-expired-saturation-held", { now, leaseMs: 60_000 });
    expect(heldClaim?.callId).toBe(held.id);

    const earliest = new Date(Date.now() + 50 * 60_000);
    const latest = new Date(earliest.getTime() + 1_000);
    const expired = await createOutbound(app, cookie, assistantId, phoneNumberId, "+14155554007", {
      earliestAt: earliest.toISOString(), latestAt: latest.toISOString(),
    });
    expect(await dispatcher.claimNext("worker-expired-saturated", { now: new Date(latest.getTime() + 1) })).toBeNull();
    const expiredJob = await jobFor(db, expired.id);
    const [expiredCall] = await db.db.select().from(calls).where(eq(calls.id, expired.id)).limit(1);
    expect(expiredJob.state).toBe("dead_letter");
    expect(expiredCall?.status).toBe("ended");
    const active = await db.client`SELECT call_id FROM call_concurrency_leases WHERE org_id = ${orgId} AND released_at IS NULL`;
    expect(active.map((row) => row.call_id)).toEqual([held.id]);

    await cancelOpen(dispatcher, db, orgId, held.id, new Date(latest.getTime() + 2));
    await db.client`UPDATE organization_concurrency_limits SET concurrency_limit = 10 WHERE org_id = ${orgId}`;
  });

  it("orders equal-time work by nextEligibleAt, createdAt, then stable job id", async () => {
    const earliest = new Date(Date.now() + 60 * 60_000);
    const batch = await createScheduledBatch(
      app,
      cookie,
      assistantId,
      phoneNumberId,
      ["+14155554011", "+14155554012", "+14155554013"],
      earliest,
    );
    const rows = await db.db.select().from(callDispatchJobs)
      .where(and(eq(callDispatchJobs.orgId, orgId), eq(callDispatchJobs.nextEligibleAt, earliest)));
    const batchIds = new Set(batch.map((call) => call.id));
    const expected = rows.filter((row) => batchIds.has(row.callId)).sort((a, b) => a.id.localeCompare(b.id));
    expect(expected).toHaveLength(3);
    expect(new Set(expected.map((row) => row.createdAt.toISOString())).size).toBe(1);

    const actualJobIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const claim = await dispatcher.claimNext(`worker-order-${index}`, { now: earliest });
      expect(claim).toBeTruthy();
      actualJobIds.push(claim!.jobId);
    }
    expect(actualJobIds).toEqual(expected.map((row) => row.id));
    for (const call of batch) await cancelOpen(dispatcher, db, orgId, call.id, new Date(earliest.getTime() + 1));
  });

  it("freezes Tool Latest and pinned versions in the claim-time immutable runtime snapshot", async () => {
    const latestCreated = await createTool(app, cookie, "dispatch_latest_tool");
    const latestTool = json<any>(latestCreated);
    const latestV1 = await publishTool(app, cookie, latestTool.id, latestCreated.headers.etag as string);

    const pinnedCreated = await createTool(app, cookie, "dispatch_pinned_tool");
    const pinnedTool = json<any>(pinnedCreated);
    const pinnedV1 = await publishTool(app, cookie, pinnedTool.id, pinnedCreated.headers.etag as string);
    const pinnedV1Id = await toolVersionId(app, cookie, pinnedTool.id, "v1");

    const assistantCreated = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Dispatcher tool snapshot assistant" },
    });
    expect(assistantCreated.statusCode).toBe(201);
    const runtimeAssistant = json<any>(assistantCreated);
    const bindings = await replaceBindings(app, cookie, runtimeAssistant.id, assistantCreated.headers.etag as string, [
      { toolId: latestTool.id, versionMode: "latest", toolVersionId: null },
      { toolId: pinnedTool.id, versionMode: "pinned", toolVersionId: pinnedV1Id },
    ]);
    const assistantV1 = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: `/dashboard/v1/assistants/${runtimeAssistant.id}/publish`,
      headers: { cookie, "if-match": bindings.headers.etag as string },
      payload: {},
    });
    expect(assistantV1.statusCode).toBe(200);

    const earliest = new Date(Date.now() + 70 * 60_000);
    const scheduled = await createOutbound(app, cookie, runtimeAssistant.id, phoneNumberId, "+14155554014", {
      earliestAt: earliest.toISOString(), latestAt: new Date(earliest.getTime() + 60_000).toISOString(),
    });

    const latestDraftV2 = await patchTool(app, cookie, latestTool.id, latestV1.headers.etag as string, "latest v2");
    await publishTool(app, cookie, latestTool.id, latestDraftV2.headers.etag as string);
    const pinnedDraftV2 = await patchTool(app, cookie, pinnedTool.id, pinnedV1.headers.etag as string, "pinned v2");
    await publishTool(app, cookie, pinnedTool.id, pinnedDraftV2.headers.etag as string);

    const claim = await dispatcher.claimNext("worker-tool-freeze", { now: earliest });
    expect(claim?.callId).toBe(scheduled.id);
    const latestV2Id = await toolVersionId(app, cookie, latestTool.id, "v2");
    expect(claim?.runtime.toolVersions).toEqual(expect.arrayContaining([
      { toolId: latestTool.id, toolVersionId: latestV2Id, toolVersion: "v2" },
      { toolId: pinnedTool.id, toolVersionId: pinnedV1Id, toolVersion: "v1" },
    ]));

    const latestAfterClaim = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/tools/${latestTool.id}`, headers: { cookie },
    });
    expect(latestAfterClaim.statusCode).toBe(200);
    const latestDraftV3 = await patchTool(app, cookie, latestTool.id, latestAfterClaim.headers.etag as string, "latest v3");
    await publishTool(app, cookie, latestTool.id, latestDraftV3.headers.etag as string);

    const [resolution] = await db.db.select().from(callRuntimeResolutions).where(eq(callRuntimeResolutions.callId, scheduled.id)).limit(1);
    expect(resolution?.toolVersions).toEqual(claim?.runtime.toolVersions);
    expect(JSON.stringify(resolution)).not.toContain("serverUrlSecret");
    await cancelOpen(dispatcher, db, orgId, scheduled.id, new Date(earliest.getTime() + 1));
  });

  it("keeps Squad target identity authoritative through dispatch and historical Squad deletion", async () => {
    const entry = await createAssistant(app, cookie, "Squad entry dispatcher assistant");
    const squadId = "sqd_dispatch_historical";
    const now = new Date();
    await db.db.insert(squads).values({
      id: squadId,
      orgId,
      name: "Historical Dispatch Squad",
      entryAssistantId: entry.assistant.id,
      createdAt: now,
      updatedAt: now,
    });
    const squadCall = await createWeb(app, cookie, { squadId });
    expect(squadCall.squadId).toBe(squadId);
    expect(squadCall.assistantId).toBe(entry.assistant.id);

    await db.db.update(squads).set({ deletedAt: new Date(now.getTime() + 1), updatedAt: new Date(now.getTime() + 1) }).where(eq(squads.id, squadId));
    const claim = await dispatcher.claimNext("worker-squad-historical", { now: new Date(Date.now() + 2_000) });
    expect(claim?.callId).toBe(squadCall.id);
    const [stored] = await db.db.select().from(calls).where(eq(calls.id, squadCall.id)).limit(1);
    expect(stored).toMatchObject({ squadId, targetKind: "squad", assistantId: entry.assistant.id });

    await expect(db.client`
      UPDATE calls SET squad_id = NULL, target_kind = 'assistant', updated_at = now() WHERE id = ${squadCall.id}
    `).rejects.toMatchObject({ code: "23514" });

    const foreign = await signup(app, "claim-squad-foreign@example.com", "Claim Squad Foreign Org");
    const foreignAssistant = await createAssistant(app, foreign.cookie, "Foreign dispatcher assistant");
    await expect(db.client`
      UPDATE calls SET assistant_id = ${foreignAssistant.assistant.id}, updated_at = now() WHERE id = ${squadCall.id}
    `).rejects.toThrow();

    await cancelOpen(dispatcher, db, orgId, squadCall.id, new Date(Date.now() + 3_000));
  });

  it("never persists or returns operational Assistant secret material in a DispatchClaim", async () => {
    const secret = "claim-secret-material-MUST-NOT-LEAK";
    const secured = await createAssistant(app, cookie, "Secret-safe dispatcher assistant", {
      serverUrl: "https://example.invalid/hook",
      serverUrlSecret: secret,
    });
    const call = await createWeb(app, cookie, { assistantId: secured.assistant.id });
    const claim = await dispatcher.claimNext("worker-secret-safe", { now: new Date(Date.now() + 2_000) });
    expect(claim?.callId).toBe(call.id);
    expect(JSON.stringify(claim)).not.toContain(secret);

    const persistence = await Promise.all([
      db.client`SELECT * FROM call_runtime_resolutions WHERE call_id = ${call.id}`,
      db.client`SELECT * FROM call_dispatch_jobs WHERE call_id = ${call.id}`,
      db.client`SELECT * FROM call_dispatch_attempts WHERE call_id = ${call.id}`,
      db.client`SELECT * FROM call_concurrency_leases WHERE call_id = ${call.id}`,
      db.client`SELECT * FROM audit_events WHERE resource_id = ${call.id}`,
      db.client`SELECT * FROM outbox_events WHERE aggregate_id = ${call.id}`,
    ]);
    expect(JSON.stringify(persistence)).not.toContain(secret);
    await cancelOpen(dispatcher, db, orgId, call.id, new Date(Date.now() + 3_000));
  });
});
