import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { auditEvents, calls, runtimeSessions } from "../../src/common/db/schema.js";
import type { Principal } from "../../src/common/http/request-context.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { sha256 } from "../../src/common/security/hashing.js";
import type { EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter } from "../../src/modules/runtime/runtime-room-adapter.js";
import { WebRuntimeAdmissionService } from "../../src/modules/runtime/web-runtime-admission.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

class FakeRoomAdapter implements RuntimeRoomAdapter {
  readonly provider = "livekit" as const;
  readonly serverUrl = "wss://runtime.test.invalid";
  readonly ensureInputs: EnsureRuntimeRoomInput[] = [];
  readonly mintInputs: MintRuntimeParticipantInput[] = [];
  readonly deleted: string[] = [];
  failNextEnsure: Error | null = null;
  failNextMint: Error | null = null;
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

  async mintParticipant(input: MintRuntimeParticipantInput) {
    this.mintInputs.push(input);
    if (this.failNextMint) {
      const error = this.failNextMint;
      this.failNextMint = null;
      throw error;
    }
    return { participantToken: `signed-token-${this.mintInputs.length}`, expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }

  async deleteRoom(roomName: string): Promise<void> { this.deleted.push(roomName); }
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

describe.sequential("durable web runtime admission", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let cookie = "";
  let orgId = "";
  let userId = "";
  let assistantId = "";
  let principal: Principal;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    const owner = await signup(app, "web-runtime-owner@example.com", "Web Runtime Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    userId = owner.body.user.id;
    principal = { authType: "session", actorId: userId, userId, sessionId: "test-session", orgId, role: "owner", scopes: ["*"] };
    assistantId = (await publishedAssistant(app, cookie, "Published web runtime")).id;
  });

  afterAll(async () => { await app?.close(); });

  it("provisions one opaque room and issues repeatable short-lived credentials without persisting tokens", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const service = new WebRuntimeAdmissionService(db, rooms);
    const first = await service.admit(orgId, call.id, principal, "request-one");
    const second = await service.admit(orgId, call.id, principal, "request-two");

    expect(first).toMatchObject({ provider: "livekit", serverUrl: rooms.serverUrl, participantToken: "signed-token-1" });
    expect(second).toMatchObject({ sessionId: first.sessionId, participantToken: "signed-token-2" });
    expect(first.sessionId).toMatch(/^rts_[0-9a-hjkmnp-tv-z]{26}$/);
    expect(rooms.ensureInputs).toHaveLength(1);
    expect(rooms.ensureInputs[0]).toEqual({ roomName: first.sessionId, metadata: JSON.stringify({ sessionId: first.sessionId }) });
    expect(rooms.mintInputs).toHaveLength(2);
    expect(rooms.mintInputs[0]!.identity).toBe(rooms.mintInputs[1]!.identity);

    const [stored] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.callId, call.id));
    expect(stored).toMatchObject({ id: first.sessionId, orgId, callId: call.id, state: "ready", providerRoomName: first.sessionId, provisionAttempt: 1 });
    expect(stored?.assistantVersionId).toBe(call.resolvedAssistantVersionId);
    expect(JSON.stringify(stored)).not.toContain("signed-token");
    const audits = await db.db.select().from(auditEvents).where(and(eq(auditEvents.resourceType, "runtime_session"), eq(auditEvents.resourceId, first.sessionId)));
    expect(audits).toHaveLength(2);
    expect(JSON.stringify(audits)).not.toContain("signed-token");
  });

  it("assigns one live provisioning owner and rejects a concurrent duplicate without a second provider side effect", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    let release!: () => void;
    rooms.blockEnsure = new Promise<void>((resolve) => { release = resolve; });
    const service = new WebRuntimeAdmissionService(db, rooms);
    const first = service.admit(orgId, call.id, principal);
    while (rooms.ensureInputs.length === 0) await new Promise((resolve) => { setTimeout(resolve, 1); });
    const [provisioning] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.callId, call.id));
    await expect(db.client`
      UPDATE runtime_sessions
      SET provision_attempt = ${provisioning!.provisionAttempt + 1},
          provision_lease_token_hash = ${sha256("forged-owner")},
          provision_lease_expires_at = ${new Date(Date.now() + 60_000).toISOString()}::timestamptz,
          updated_at = ${new Date().toISOString()}::timestamptz
      WHERE id = ${provisioning!.id}
    `).rejects.toThrow(/live provision lease cannot be stolen/);
    await expect(service.admit(orgId, call.id, principal)).rejects.toMatchObject({ code: "RUNTIME_ROOM_PROVISIONING", statusCode: 409, retryable: true });
    release();
    await first;
    expect(rooms.ensureInputs).toHaveLength(1);
  });

  it("persists a sanitized failed attempt and recovers the same room identity on the next attempt", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    rooms.failNextEnsure = new Error("provider failed with\nunsafe diagnostics");
    const service = new WebRuntimeAdmissionService(db, rooms);
    await expect(service.admit(orgId, call.id, principal)).rejects.toMatchObject({ code: "RUNTIME_ROOM_PROVISION_FAILED", statusCode: 503 });
    const [failed] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.callId, call.id));
    expect(failed).toMatchObject({ state: "failed", provisionAttempt: 1, failureCode: "runtime_room_provision_failed" });
    expect(failed?.failureMessage).not.toContain("\n");

    const recovered = await service.admit(orgId, call.id, principal);
    const [ready] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.callId, call.id));
    expect(ready).toMatchObject({ id: failed!.id, state: "ready", provisionAttempt: 2, failureCode: null, failureMessage: null });
    expect(recovered.sessionId).toBe(failed!.id);
    expect(rooms.ensureInputs.map((input) => input.roomName)).toEqual([failed!.id, failed!.id]);
  });

  it("keeps a ready room reusable when local participant credential issuance fails transiently", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    rooms.failNextMint = new Error("signer temporarily unavailable");
    const service = new WebRuntimeAdmissionService(db, rooms);
    await expect(service.admit(orgId, call.id, principal)).rejects.toMatchObject({ code: "RUNTIME_PARTICIPANT_TOKEN_FAILED", statusCode: 503, retryable: true });
    const [ready] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.callId, call.id));
    expect(ready).toMatchObject({ state: "ready", provisionAttempt: 1 });
    const retried = await service.admit(orgId, call.id, principal);
    expect(retried.sessionId).toBe(ready!.id);
    expect(rooms.ensureInputs).toHaveLength(1);
  });

  it("converges the runtime session to ended when the authoritative Call ends", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const service = new WebRuntimeAdmissionService(db, rooms);
    const admitted = await service.admit(orgId, call.id, principal);
    await app.get(CallService).transition(orgId, call.id, "ended", { actorType: "worker", actorId: "runtime-test", endedReason: "participant_left" });
    const [ended] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.id, admitted.sessionId));
    expect(ended).toMatchObject({ state: "ended", endedReason: "call_ended:participant_left", failureCode: null });
    expect(ended?.endedAt).toBeInstanceOf(Date);
    await expect(service.admit(orgId, call.id, principal)).rejects.toMatchObject({ code: "CALL_ALREADY_ENDED", statusCode: 409 });
  });

  it("enforces runtime identity, ownership generations, state shape, and durable no-delete in PostgreSQL", async () => {
    const call = await webCall(app, cookie, assistantId);
    const rooms = new FakeRoomAdapter();
    const service = new WebRuntimeAdmissionService(db, rooms);
    const admitted = await service.admit(orgId, call.id, principal);
    const [stored] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.id, admitted.sessionId));

    await expect(db.db.update(runtimeSessions).set({ providerRoomName: "rts_01hzy3y5qw7kc7m0vp8eyz2g2a" }).where(eq(runtimeSessions.id, admitted.sessionId))).rejects.toThrow();
    await expect(db.db.update(runtimeSessions).set({ state: "active" }).where(eq(runtimeSessions.id, admitted.sessionId))).rejects.toThrow();
    await expect(db.db.update(runtimeSessions).set({ provisionAttempt: stored!.provisionAttempt + 2 }).where(eq(runtimeSessions.id, admitted.sessionId))).rejects.toThrow();
    await expect(db.db.delete(runtimeSessions).where(eq(runtimeSessions.id, admitted.sessionId))).rejects.toThrow();
  });

  it("derives tenant and execution authority from the principal and rejects foreign or disallowed Calls", async () => {
    const call = await webCall(app, cookie, assistantId);
    const other = await signup(app, "web-runtime-other@example.com", "Other Runtime Org");
    const service = new WebRuntimeAdmissionService(db, new FakeRoomAdapter());
    await expect(service.admit(other.body.organization.id, call.id, {
      authType: "session", actorId: other.body.user.id, userId: other.body.user.id, orgId: other.body.organization.id, role: "owner", scopes: ["*"],
    })).rejects.toMatchObject({ code: "CALL_NOT_FOUND", statusCode: 404 });
    await expect(service.admit(orgId, call.id, {
      authType: "apiKey", actorId: "key_disallowed", apiKeyId: "key_disallowed", orgId, scopes: ["call:write"], allowedAssistants: ["asst_not_allowed"],
    })).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
  });

  it("exposes authenticated endpoints and fails closed when realtime transport is not configured", async () => {
    const call = await webCall(app, cookie, assistantId);
    const malformed = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/calls/not-a-call/web-session", headers: { cookie } });
    expect(malformed.statusCode).toBe(422);
    const unavailable = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: `/dashboard/v1/calls/${call.id}/web-session`, headers: { cookie } });
    expect(unavailable.statusCode).toBe(503);
    expect(json<any>(unavailable).error).toMatchObject({ code: "RUNTIME_REALTIME_UNAVAILABLE", retryable: true });
    const unauthenticated = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: `/dashboard/v1/calls/${call.id}/web-session` });
    expect(unauthenticated.statusCode).toBe(401);
  });
});
