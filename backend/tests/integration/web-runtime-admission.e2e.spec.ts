import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { auditEvents, calls, runtimeSessions } from "../../src/common/db/schema.js";
import type { Principal } from "../../src/common/http/request-context.js";
import type { TransportDispatchInput } from "../../src/modules/calls/call-transport-provider.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { RuntimeExecutionService, VOICEMAIL_TOOL_DETECTION_SOURCE } from "../../src/modules/runtime/runtime-execution.service.js";
import { ProviderUsageService } from "../../src/modules/usage/provider-usage.service.js";
import { RuntimeToolResolutionService } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { RuntimeProvisioningService } from "../../src/modules/runtime/runtime-provisioning.service.js";
import type {
  EnsureRuntimeAgentDispatchInput, EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter,
} from "../../src/modules/runtime/runtime-room-adapter.js";
import { WebRuntimeAdmissionService } from "../../src/modules/runtime/web-runtime-admission.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

class FakeRoomAdapter implements RuntimeRoomAdapter {
  readonly provider = "livekit" as const;
  readonly serverUrl = "wss://runtime.test.invalid";
  readonly ensureInputs: EnsureRuntimeRoomInput[] = [];
  readonly dispatchInputs: EnsureRuntimeAgentDispatchInput[] = [];
  readonly mintInputs: MintRuntimeParticipantInput[] = [];
  readonly deletedRooms: string[] = [];
  readonly deletedDispatches: Array<{ id: string; roomName: string }> = [];
  failNextEnsure: Error | null = null;
  blockEnsure: Promise<void> | null = null;

  async ensureRoom(input: EnsureRuntimeRoomInput): Promise<void> {
    this.ensureInputs.push(input);
    if (this.blockEnsure) await this.blockEnsure;
    if (this.failNextEnsure) {
      const error = this.failNextEnsure;
      this.failNextEnsure = null;
      throw error;
    }
  }
  async ensureAgentDispatch(input: EnsureRuntimeAgentDispatchInput): Promise<{ dispatchId: string }> {
    this.dispatchInputs.push(input);
    return { dispatchId: `AD_runtime_${this.dispatchInputs.length}` };
  }
  async mintParticipant(input: MintRuntimeParticipantInput) {
    this.mintInputs.push(input);
    return { participantToken: `signed-token-${this.mintInputs.length}`, expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(id: string, roomName: string): Promise<void> { this.deletedDispatches.push({ id, roomName }); }
  async deleteRoom(roomName: string): Promise<void> { this.deletedRooms.push(roomName); }
}

async function signup(app: NestFastifyApplication, email: string, organizationName: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/auth/signup", payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

async function publishedAssistant(app: NestFastifyApplication, cookie: string, name: string) {
  const created = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name } });
  expect(created.statusCode).toBe(201);
  const assistant = json<any>(created);
  const published = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`, headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);
  return assistant;
}

async function webCall(app: NestFastifyApplication, cookie: string, assistantId: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/calls", headers: { cookie }, payload: { transport: { type: "web" }, assistantId },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

function dispatchInput(call: any, orgId: string): TransportDispatchInput {
  return {
    attemptId: "cda_01hzy3y5qw7kc7m0vp8eyz2g2a",
    callId: call.id,
    orgId,
    providerIdempotencyKey: `acalys-call-${call.id}`,
    runtime: {
      assistantVersionId: call.resolvedAssistantVersionId,
      assistantVersion: call.resolvedAssistantVersion,
      toolVersions: [],
    },
  };
}

describe.sequential("durable web runtime authority", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let toolResolution: RuntimeToolResolutionService;
  let cookie = "";
  let orgId = "";
  let userId = "";
  let assistantId = "";
  let principal: Principal;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    toolResolution = app.get(RuntimeToolResolutionService);
    const owner = await signup(app, "web-runtime-owner@example.com", "Web Runtime Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    userId = owner.body.user.id;
    principal = { authType: "session", actorId: userId, userId, sessionId: "test-session", orgId, role: "owner", scopes: ["*"] };
    assistantId = (await publishedAssistant(app, cookie, "Published web runtime")).id;
  });

  afterAll(async () => { await app?.close(); });

  it("lets durable dispatch provision exactly once and keeps HTTP admission side-effect free", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const admission = new WebRuntimeAdmissionService(db, rooms);
    await expect(admission.admit(orgId, call.id, principal)).rejects.toMatchObject({ code: "RUNTIME_SESSION_NOT_READY", statusCode: 409, retryable: true });
    expect(rooms.ensureInputs).toHaveLength(0);

    const provisioning = new RuntimeProvisioningService(db, rooms, toolResolution);
    const firstSession = await provisioning.provision(dispatchInput(call, orgId));
    const sameSession = await provisioning.provision(dispatchInput(call, orgId));
    const first = await admission.admit(orgId, call.id, principal, "request-one");
    const second = await admission.admit(orgId, call.id, principal, "request-two");

    expect(firstSession.id).toBe(sameSession.id);
    expect(first).toMatchObject({ sessionId: firstSession.id, provider: "livekit", participantToken: "signed-token-1" });
    expect(second).toMatchObject({ sessionId: firstSession.id, participantToken: "signed-token-2" });
    expect(rooms.ensureInputs).toHaveLength(1);
    expect(rooms.dispatchInputs).toHaveLength(1);
    expect(rooms.dispatchInputs[0]).toMatchObject({ roomName: firstSession.id, metadata: JSON.stringify({ sessionId: firstSession.id }) });
    const [stored] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.callId, call.id));
    expect(stored).toMatchObject({
      id: firstSession.id, state: "ready", providerAgentDispatchId: "AD_runtime_1",
      dispatchIdempotencyKey: `acalys-call-${call.id}`, executionAttempt: 0,
    });
    expect(JSON.stringify(stored)).not.toContain("signed-token");
    const audits = await db.db.select().from(auditEvents).where(and(eq(auditEvents.resourceType, "runtime_session"), eq(auditEvents.resourceId, firstSession.id)));
    expect(audits).toHaveLength(2);
  });

  it("fences concurrent provisioning and produces one provider side effect", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    let release!: () => void;
    rooms.blockEnsure = new Promise<void>((resolve) => { release = resolve; });
    const provisioning = new RuntimeProvisioningService(db, rooms, toolResolution);
    const first = provisioning.provision(dispatchInput(call, orgId));
    while (rooms.ensureInputs.length === 0) await new Promise((resolve) => { setTimeout(resolve, 1); });
    await expect(provisioning.provision(dispatchInput(call, orgId))).rejects.toMatchObject({ code: "RUNTIME_ROOM_PROVISIONING", statusCode: 409 });
    release();
    await first;
    expect(rooms.ensureInputs).toHaveLength(1);
    expect(rooms.dispatchInputs).toHaveLength(1);
  });

  it("persists sanitized provisioning failure and recovers the same opaque identity", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    rooms.failNextEnsure = new Error("provider failed with\nunsafe diagnostics");
    const provisioning = new RuntimeProvisioningService(db, rooms, toolResolution);
    await expect(provisioning.provision(dispatchInput(call, orgId))).rejects.toThrow();
    const [failed] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.callId, call.id));
    expect(failed).toMatchObject({ state: "failed", provisionAttempt: 1, failureCode: "runtime_provision_failed" });
    expect(failed?.failureMessage).not.toContain("\n");
    const recovered = await provisioning.provision(dispatchInput(call, orgId));
    expect(recovered).toMatchObject({ id: failed!.id, state: "ready", provisionAttempt: 2, failureCode: null });
    expect(rooms.ensureInputs.map((input) => input.roomName)).toEqual([failed!.id, failed!.id]);
  });

  it("fences media-worker claims, extends leases, and rejects stale tokens on real PostgreSQL", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const session = await new RuntimeProvisioningService(db, rooms, toolResolution).provision(dispatchInput(call, orgId));
    const executions = new RuntimeExecutionService(db, new ProviderUsageService(db));
    const claim = await executions.claim(session.id, "runtime-worker-1", "livekit-job-1");
    expect(claim.admission).toMatchObject({ callId: call.id, sessionId: session.id, assistantVersionId: call.resolvedAssistantVersionId });
    expect(JSON.stringify(await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.id, session.id)))).not.toContain(claim.leaseToken);
    await expect(executions.claim(session.id, "runtime-worker-2", "livekit-job-2")).rejects.toMatchObject({ code: "RUNTIME_EXECUTION_LEASE_OWNED" });
    const heartbeat = await executions.heartbeat({
      sessionId: session.id, attempt: claim.attempt, workerId: "runtime-worker-1", jobId: "livekit-job-1", leaseToken: claim.leaseToken,
    });
    expect(heartbeat.outcome).toBe("extended");
    await expect(executions.heartbeat({
      sessionId: session.id, attempt: claim.attempt, workerId: "runtime-worker-1", jobId: "livekit-job-1", leaseToken: "x".repeat(43),
    })).rejects.toMatchObject({ code: "RUNTIME_EXECUTION_LEASE_STALE" });
    await executions.finish({
      sessionId: session.id, attempt: claim.attempt, workerId: "runtime-worker-1", jobId: "livekit-job-1", leaseToken: claim.leaseToken,
    }, {
      reason: "participant_left",
      variableValues: { customerName: "Jane", bookingSummary: "Jane requested Tuesday" },
      variableProvenance: { customerName: [{ source: "HANDOFF_EXTRACTION", sequence: 4 }] },
    });
    expect(await new RuntimeProvisioningService(db, rooms, toolResolution).status(`acalys-call-${call.id}`, session.id)).toEqual({ status: "completed", endedReason: "runtime_participant_left" });
    const readback = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: `/dashboard/v1/calls/${call.id}`, headers: { cookie } });
    expect(readback.statusCode).toBe(200);
    expect(json<any>(readback).artifact).toEqual({ variableValues: { customerName: "Jane", bookingSummary: "Jane requested Tuesday" } });
  });

  /**
   * The voicemail Tool is evidence, not just a way of hanging up. It is what lets a campaign's
   * `voicemail` counter move -- and keeps `connected` from counting a mailbox -- in a deployment
   * with no carrier AMD at all.
   */
  it("a session that ends by leaving a voicemail records a machine answer on the Call", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const session = await new RuntimeProvisioningService(db, rooms, toolResolution).provision(dispatchInput(call, orgId));
    const executions = new RuntimeExecutionService(db, new ProviderUsageService(db));
    const claim = await executions.claim(session.id, "runtime-worker-vm", "livekit-job-vm");
    await executions.finish({
      sessionId: session.id, attempt: claim.attempt, workerId: "runtime-worker-vm", jobId: "livekit-job-vm", leaseToken: claim.leaseToken,
    }, { reason: "voicemail" });

    expect(await new RuntimeProvisioningService(db, rooms, toolResolution).status(`acalys-call-${call.id}`, session.id))
      .toEqual({ status: "completed", endedReason: "runtime_voicemail" });
    const [row] = await db.db.select().from(calls).where(eq(calls.id, call.id));
    expect(row).toMatchObject({
      answerKind: "machine",
      answerDetectionSource: VOICEMAIL_TOOL_DETECTION_SOURCE,
      answerDetectionConfidence: null,
    });
    expect(row!.answerDetectionAt).toBeInstanceOf(Date);
  });

  it("never overwrites an answer something observed first", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const session = await new RuntimeProvisioningService(db, rooms, toolResolution).provision(dispatchInput(call, orgId));
    // A carrier said a human picked up. A model later deciding it heard a mailbox does not get
    // to rewrite that -- and the immutability trigger would refuse the attempt anyway, which
    // would fail the whole terminal write. The conditional update must not even try.
    await app.get(CallService).recordAnswerDetection(orgId, call.id, {
      kind: "human", source: "carrier-amd", confidence: 0.93, observedAt: new Date("2030-01-01T00:00:05.000Z"),
    });
    const executions = new RuntimeExecutionService(db, new ProviderUsageService(db));
    const claim = await executions.claim(session.id, "runtime-worker-vm2", "livekit-job-vm2");
    await expect(executions.finish({
      sessionId: session.id, attempt: claim.attempt, workerId: "runtime-worker-vm2", jobId: "livekit-job-vm2", leaseToken: claim.leaseToken,
    }, { reason: "voicemail" })).resolves.toMatchObject({ state: "ended", alreadyTerminal: false });

    const [row] = await db.db.select().from(calls).where(eq(calls.id, call.id));
    expect(row).toMatchObject({ answerKind: "human", answerDetectionSource: "carrier-amd" });
  });

  it("recovers only an actually expired execution lease with a new fenced generation", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const session = await new RuntimeProvisioningService(db, rooms, toolResolution).provision(dispatchInput(call, orgId));
    const executions = new RuntimeExecutionService(db, new ProviderUsageService(db));
    const first = await executions.claim(session.id, "runtime-worker-expired-1", "livekit-job-expired-1", { leaseMs: 10 });
    await new Promise((resolve) => { setTimeout(resolve, 25); });
    const recovered = await executions.claim(session.id, "runtime-worker-expired-2", "livekit-job-expired-2");
    expect(recovered.attempt).toBe(first.attempt + 1);
    await expect(executions.heartbeat({
      sessionId: session.id, attempt: first.attempt, workerId: "runtime-worker-expired-1", jobId: "livekit-job-expired-1", leaseToken: first.leaseToken,
    })).rejects.toMatchObject({ code: "RUNTIME_EXECUTION_LEASE_STALE" });
    await executions.finish({
      sessionId: session.id, attempt: recovered.attempt, workerId: "runtime-worker-expired-2", jobId: "livekit-job-expired-2", leaseToken: recovered.leaseToken,
    }, { reason: "stopped" });
  });

  it("terminally expires a named dispatch which no media worker claims by its database deadline", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const runtime = new RuntimeProvisioningService(db, rooms, toolResolution);
    const session = await runtime.provision(dispatchInput(call, orgId));
    expect(await runtime.status(`acalys-call-${call.id}`, session.id, { workerStartTimeoutMs: 0 })).toEqual({
      status: "completed",
      endedReason: "runtime_failed:runtime_worker_start_timeout",
    });
    const [failed] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.id, session.id));
    expect(failed).toMatchObject({ state: "failed", failureCode: "runtime_worker_start_timeout", executionAttempt: 0 });
    await expect(new RuntimeExecutionService(db, new ProviderUsageService(db)).claim(session.id, "runtime-worker-too-late", "livekit-job-too-late"))
      .rejects.toMatchObject({ code: "RUNTIME_EXECUTION_NOT_CLAIMABLE" });
    await expect(runtime.cleanup(`acalys-call-${call.id}`, session.id)).resolves.toBe("already_terminal");
    expect(rooms.deletedDispatches).toEqual([{ id: "AD_runtime_1", roomName: session.providerRoomName }]);
    expect(rooms.deletedRooms).toEqual([session.providerRoomName]);
  });

  it("converges an active runtime to the Call's authoritative terminal outcome", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const session = await new RuntimeProvisioningService(db, rooms, toolResolution).provision(dispatchInput(call, orgId));
    const executions = new RuntimeExecutionService(db, new ProviderUsageService(db));
    const claim = await executions.claim(session.id, "runtime-worker-terminal", "livekit-job-terminal");
    await app.get(CallService).transition(orgId, call.id, "ended", { actorType: "worker", actorId: "runtime-test", endedReason: "participant_left" });
    expect(await executions.heartbeat({
      sessionId: session.id, attempt: claim.attempt, workerId: "runtime-worker-terminal", jobId: "livekit-job-terminal", leaseToken: claim.leaseToken,
    })).toEqual({ outcome: "terminal" });
    const [ended] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.id, session.id));
    expect(ended).toMatchObject({ state: "ended", endedReason: "call_ended:participant_left", executionLeaseTokenHash: null });
  });

  it("does not erase a failed runtime when its parent Call subsequently ends", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const session = await new RuntimeProvisioningService(db, rooms, toolResolution).provision(dispatchInput(call, orgId));
    const executions = new RuntimeExecutionService(db, new ProviderUsageService(db));
    const claim = await executions.claim(session.id, "runtime-worker-failed", "livekit-job-failed");
    await executions.finish({
      sessionId: session.id,
      attempt: claim.attempt,
      workerId: "runtime-worker-failed",
      jobId: "livekit-job-failed",
      leaseToken: claim.leaseToken,
    }, { reason: "failed", error: new Error("upstream media failure") });

    await app.get(CallService).transition(orgId, call.id, "ended", {
      actorType: "worker",
      actorId: "runtime-worker-failed",
      endedReason: "runtime_execution_failed",
    });
    const [failed] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.id, session.id));
    expect(failed).toMatchObject({
      state: "failed",
      failureCode: "runtime_execution_failed",
      endedAt: null,
    });
    expect(failed!.failureMessage).toBeTruthy();
  });

  it("enforces execution identity, ownership generations, state shape, and durable no-delete in PostgreSQL", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const session = await new RuntimeProvisioningService(db, rooms, toolResolution).provision(dispatchInput(call, orgId));
    await expect(db.db.update(runtimeSessions).set({ dispatchIdempotencyKey: "acalys-call-forged" }).where(eq(runtimeSessions.id, session.id))).rejects.toThrow();
    await expect(db.db.update(runtimeSessions).set({ state: "active" }).where(eq(runtimeSessions.id, session.id))).rejects.toThrow();
    await expect(db.db.update(runtimeSessions).set({ executionAttempt: 2 }).where(eq(runtimeSessions.id, session.id))).rejects.toThrow();
    await expect(db.db.delete(runtimeSessions).where(eq(runtimeSessions.id, session.id))).rejects.toThrow();
  });

  it("freezes the LiveKit project a room was created in, and refuses to move it", async () => {
    // A room cannot migrate between projects. Permitting the column to change would point a
    // live session at a server its room was never created on, and every reconnect after that
    // would look in the wrong place and find nothing -- a participant that never arrives,
    // with no error anywhere.
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const session = await new RuntimeProvisioningService(db, rooms, toolResolution).provision(dispatchInput(call, orgId));

    // Provisioning froze the project when it created the room, so there is already a value
    // here -- that is the point. Read it rather than assuming one.
    const [frozen] = await db.db.execute<{ provider_server_url: string | null }>(sql`
      SELECT provider_server_url FROM runtime_sessions WHERE id = ${session.id}
    `) as unknown as Array<{ provider_server_url: string | null }>;
    expect(frozen!.provider_server_url).toBe(rooms.serverUrl);

    let moved: any;
    try {
      await db.db.execute(sql`
        UPDATE runtime_sessions SET provider_server_url = 'wss://elsewhere.livekit.cloud'
         WHERE id = ${session.id}
      `);
    } catch (error) { moved = error; }
    // The query builder wraps the driver error, so the SQLSTATE is on the cause. Checking the
    // code rather than a message keeps this from passing on any unrelated query failure.
    expect(moved?.cause?.code ?? moved?.code).toBe("23514");

    // And the stored value really did not move, which is the property the trigger exists for.
    const [after] = await db.db.execute<{ provider_server_url: string | null }>(sql`
      SELECT provider_server_url FROM runtime_sessions WHERE id = ${session.id}
    `) as unknown as Array<{ provider_server_url: string | null }>;
    expect(after!.provider_server_url).toBe(frozen!.provider_server_url);

    // Re-writing the SAME value is not a move, so an idempotent write still succeeds.
    await expect(db.db.execute(sql`
      UPDATE runtime_sessions SET provider_server_url = ${frozen!.provider_server_url}
       WHERE id = ${session.id}
    `)).resolves.toBeDefined();
  });

  it("bills the Call's duration to every account it was admitted against, once", async () => {
    // The real terminal path, not a hand-written row. `finish` must record inside the same
    // transaction that ends the session: a usage row written outside it could survive a
    // rolled-back end and bill for a Call that never finished.
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const session = await new RuntimeProvisioningService(db, rooms, toolResolution).provision(dispatchInput(call, orgId));
    const executions = new RuntimeExecutionService(db, new ProviderUsageService(db));
    // Claiming is what sets `activeAt` -- media has begun, so providers are engaged.
    const claim = await executions.claim(session.id, "runtime-worker-usage", "livekit-job-usage");
    await executions.finish(
      { sessionId: session.id, attempt: claim.attempt, workerId: "runtime-worker-usage", jobId: "livekit-job-usage", leaseToken: claim.leaseToken },
      { reason: "participant_left" },
    );

    const billed = await db.db.execute<{ provider_key: string; quantity: string; account_kind: string }>(
      sql`
        SELECT provider_key, quantity, account_kind FROM provider_usage_events
         WHERE org_id = ${orgId} AND resource_id = ${call.id} AND unit = 'seconds'
         ORDER BY provider_key
      `,
    );
    const rows = billed as unknown as Array<{ provider_key: string; quantity: string; account_kind: string }>;
    // One row per admitted account: a Call runs several providers concurrently and each
    // charges for the same wall clock.
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((r) => r.provider_key)).size).toBe(rows.length);
    for (const row of rows) expect(Number(row.quantity)).toBeGreaterThanOrEqual(0);

    // Finishing again is the worker retrying a terminal report. It must not bill twice.
    await executions.finish(
      { sessionId: session.id, attempt: claim.attempt, workerId: "runtime-worker-usage", jobId: "livekit-job-usage", leaseToken: claim.leaseToken },
      { reason: "participant_left" },
    );
    const after = await db.db.execute(
      sql`
        SELECT count(*)::text AS n FROM provider_usage_events
         WHERE org_id = ${orgId} AND resource_id = ${call.id} AND unit = 'seconds'
      `,
    );
    expect(Number((after as unknown as Array<{ n: string }>)[0]!.n)).toBe(rows.length);
  });

  it("derives tenant authority from the principal and leaves disabled HTTP admission fail-closed", async () => {
    const call = await webCall(app, cookie, assistantId);
    const other = await signup(app, "web-runtime-other@example.com", "Other Runtime Org");
    const service = new WebRuntimeAdmissionService(db, new FakeRoomAdapter());
    await expect(service.admit(other.body.organization.id, call.id, {
      authType: "session", actorId: other.body.user.id, userId: other.body.user.id, orgId: other.body.organization.id, role: "owner", scopes: ["*"],
    })).rejects.toMatchObject({ code: "CALL_NOT_FOUND", statusCode: 404 });
    await expect(service.admit(orgId, call.id, {
      authType: "apiKey", actorId: "key_disallowed", apiKeyId: "key_disallowed", orgId, scopes: ["call:write"], allowedAssistants: ["asst_not_allowed"],
    })).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    const unavailable = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: `/dashboard/v1/calls/${call.id}/web-session`, headers: { cookie } });
    expect(unavailable.statusCode).toBe(409);
    expect(json<any>(unavailable).error).toMatchObject({ code: "RUNTIME_SESSION_NOT_READY", retryable: true });
  });

  it("does not mint runtime credentials when only the Squad entry Assistant is allowed", async () => {
    const hidden = (await publishedAssistant(app, cookie, "Hidden Squad member")).id;
    const squadResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: "Mixed authorization Squad",
        members: [
          {
            assistantId, memberName: "entry",
            handoffTools: [{ name: "handoff_to_hidden", destinations: [{ kind: "member", toMemberName: "hidden" }] }],
          },
          { assistantId: hidden, memberName: "hidden" },
        ],
      },
    });
    expect(squadResponse.statusCode).toBe(201);
    const callResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId: json<any>(squadResponse).id },
    });
    expect(callResponse.statusCode).toBe(201);
    const call = json<any>(callResponse);
    const rooms = new FakeRoomAdapter();
    await new RuntimeProvisioningService(db, rooms, toolResolution).provision(dispatchInput(call, orgId));

    await expect(new WebRuntimeAdmissionService(db, rooms).admit(orgId, call.id, {
      authType: "apiKey", actorId: "key_entry_only", apiKeyId: "key_entry_only", orgId,
      scopes: ["call:write"], allowedAssistants: [assistantId],
    })).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    expect(rooms.mintInputs).toEqual([]);
  });
});
