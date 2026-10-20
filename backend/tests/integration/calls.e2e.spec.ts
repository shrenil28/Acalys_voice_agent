import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { auditEvents, calls, callStateTransitions, outboxEvents, phoneNumbers } from "../../src/common/db/schema.js";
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

async function createPublishedAssistant(app: NestFastifyApplication, cookie: string, name: string) {
  const created = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name } });
  expect(created.statusCode).toBe(201);
  const assistant = json<any>(created);
  const published = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`, headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);
  return { assistant, published };
}

describe.sequential("Call creation core", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let ownerCookie = "";
  let orgId = "";
  let assistantId = "";
  let phoneNumberId = "pn_test_owned";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    const owner = await signup(app, "call-owner@example.com", "Calls Org");
    ownerCookie = owner.cookie;
    orgId = owner.body.organization.id;
    const created = await createPublishedAssistant(app, ownerCookie, "Call runtime assistant");
    assistantId = created.assistant.id;
    await db.db.insert(phoneNumbers).values({ id: phoneNumberId, orgId, provider: "twilio", number: "+14155550100", name: "Owned number" });
  });

  afterAll(async () => { await app?.close(); });

  it("creates a durable web Call pinned to the exact published Assistant runtime version without persisting runtime secrets", async () => {
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: ownerCookie, "idempotency-key": "web-call-1" },
      payload: { transport: { type: "web" }, assistantId, assistantOverrides: { variableValues: { customerName: "Ada" } } },
    });
    expect(response.statusCode).toBe(201);
    const call = json<any>(response);
    expect(call).toMatchObject({ type: "webCall", status: "queued", assistantId, assistantOverrides: { variableValues: { customerName: "Ada" } } });
    expect(call.resolvedAssistantVersionId).toBeTruthy();
    expect(response.headers.location).toBe(`/dashboard/v1/calls/${call.id}`);

    const [stored] = await db.db.select().from(calls).where(eq(calls.id, call.id)).limit(1);
    expect(stored?.resolvedAssistantVersionId).toBeTruthy();
    expect(JSON.stringify(stored)).not.toContain("serverUrlSecret");
    const audits = await db.db.select().from(auditEvents).where(and(eq(auditEvents.resourceType, "call"), eq(auditEvents.resourceId, call.id)));
    const events = await db.db.select().from(outboxEvents).where(and(eq(outboxEvents.aggregateType, "call"), eq(outboxEvents.aggregateId, call.id)));
    expect(JSON.stringify(audits)).not.toContain("customerName");
    expect(JSON.stringify(events)).not.toContain("customerName");
  });

  it("replays an identical Idempotency-Key and rejects reuse with different request bytes", async () => {
    const request = { transport: { type: "web" }, assistantId };
    const first = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/calls", headers: { cookie: ownerCookie, "idempotency-key": "same-call" }, payload: request });
    const second = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/calls", headers: { cookie: ownerCookie, "idempotency-key": "same-call" }, payload: request });
    expect(second.statusCode).toBe(201);
    expect(json<any>(second).id).toBe(json<any>(first).id);

    const mismatch = await app.getHttpAdapter().getInstance().inject({ method: "POST", url: "/dashboard/v1/calls", headers: { cookie: ownerCookie, "idempotency-key": "same-call" }, payload: { ...request, assistantOverrides: { variableValues: { x: "y" } } } });
    expect(mismatch.statusCode).toBe(409);
    expect(json<any>(mismatch).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("creates scheduled batch calls without freezing current Assistant version, but explicit assistantVersion stays pinned", async () => {
    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    const batch = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: ownerCookie }, payload: {
        assistantId, phoneNumberId, customers: [{ number: "+14155550121" }, { number: "+14155550122" }], schedulePlan: { earliestAt: future },
      },
    });
    expect(batch.statusCode).toBe(201);
    const batchCalls = json<any[]>(batch);
    expect(batchCalls).toHaveLength(2);
    for (const call of batchCalls) {
      expect(call.status).toBe("scheduled");
      expect(call.resolvedAssistantVersionId).toBeUndefined();
    }
    const service = app.get(CallService);
    await expect(service.transition(orgId, batchCalls[0]!.id, "queued", { actorType: "worker", actorId: "worker_test" }))
      .rejects.toMatchObject({ code: "CALL_RUNTIME_VERSION_REQUIRED", statusCode: 409 });

    const pinned = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: ownerCookie }, payload: {
        assistantId, assistantVersion: "v1", phoneNumberId, customer: { number: "+14155550123" }, schedulePlan: { earliestAt: future },
      },
    });
    expect(pinned.statusCode).toBe(201);
    expect(json<any>(pinned).assistantVersion).toBe("v1");
    expect(json<any>(pinned).resolvedAssistantVersionId).toBeUndefined();
  });

  it("freezes immediate outbound carrier identity and refuses to rewrite it", async () => {
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/calls",
      headers: { cookie: ownerCookie },
      payload: { assistantId, phoneNumberId, customer: { number: "+14155550124" } },
    });
    expect(response.statusCode).toBe(201);
    const created = json<any>(response);
    const [stored] = await db.db.select().from(calls).where(eq(calls.id, created.id)).limit(1);
    expect(stored).toMatchObject({
      telephonySnapshotVersion: 1,
      telephonyProvider: "twilio",
      telephonyCredentialSource: "legacy_phone_number",
      telephonyProviderAccountId: null,
      telephonyProviderSecretVersion: null,
      callerNumber: "+14155550100",
      telephonySipBindingId: null,
    });
    await expect(db.db.update(calls).set({ callerNumber: "+14155550999" }).where(eq(calls.id, created.id)))
      .rejects.toThrow();
    const [unchanged] = await db.db.select({ callerNumber: calls.callerNumber })
      .from(calls).where(eq(calls.id, created.id)).limit(1);
    expect(unchanged?.callerNumber).toBe("+14155550100");
  });

  it("serializes lifecycle transitions, keeps duplicate delivery idempotent, and rejects direct status mutation without history", async () => {
    const createdResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: ownerCookie },
      payload: { transport: { type: "web" }, assistantId },
    });
    expect(createdResponse.statusCode).toBe(201);
    const created = json<any>(createdResponse);
    const service = app.get(CallService);

    const ringing = await service.transition(orgId, created.id, "ringing", { actorType: "worker", actorId: "worker_test", reason: "provider.ringing" });
    expect(ringing.status).toBe("ringing");
    const duplicateRinging = await service.transition(orgId, created.id, "ringing", { actorType: "worker", actorId: "worker_test", reason: "duplicate.delivery" });
    expect(duplicateRinging.status).toBe("ringing");
    await service.transition(orgId, created.id, "in-progress", { actorType: "worker", actorId: "worker_test", reason: "provider.answered" });
    const ended = await service.transition(orgId, created.id, "ended", { actorType: "worker", actorId: "worker_test", reason: "provider.completed", endedReason: "customer-ended-call" });
    expect(ended.status).toBe("ended");
    expect(ended.startedAt).toBeTruthy();
    expect(ended.endedAt).toBeTruthy();
    expect(ended.endedReason).toBe("customer-ended-call");

    const history = await db.db.select().from(callStateTransitions).where(eq(callStateTransitions.callId, created.id)).orderBy(callStateTransitions.sequence);
    expect(history.map((item) => [item.sequence, item.fromStatus, item.toStatus])).toEqual([
      [1, null, "queued"],
      [2, "queued", "ringing"],
      [3, "ringing", "in-progress"],
      [4, "in-progress", "ended"],
    ]);

    const anotherResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: ownerCookie }, payload: { transport: { type: "web" }, assistantId },
    });
    expect(anotherResponse.statusCode).toBe(201);
    const another = json<any>(anotherResponse);
    await expect(
      db.db.transaction(async (tx) => {
        await tx.update(calls).set({ status: "ended", endedAt: new Date(), endedReason: "direct-sql" }).where(eq(calls.id, another.id));
      }),
    ).rejects.toThrow();
  });

  it("paginates Calls with a stable createdAt/id cursor and reports total matching count in headers", async () => {
    for (let index = 0; index < 3; index += 1) {
      const response = await app.getHttpAdapter().getInstance().inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie: ownerCookie }, payload: { transport: { type: "web" }, assistantId },
      });
      expect(response.statusCode).toBe(201);
    }
    const first = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?assistantIds=${encodeURIComponent(assistantId)}&limit=2`, headers: { cookie: ownerCookie },
    });
    expect(first.statusCode).toBe(200);
    expect(json<any[]>(first)).toHaveLength(2);
    expect(first.headers["x-has-more"]).toBe("true");
    expect(Number(first.headers["x-total-count"])).toBeGreaterThanOrEqual(3);
    expect(first.headers["x-next-cursor"]).toBeTruthy();

    const second = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?assistantIds=${encodeURIComponent(assistantId)}&limit=2&cursor=${encodeURIComponent(first.headers["x-next-cursor"] as string)}`, headers: { cookie: ownerCookie },
    });
    expect(second.statusCode).toBe(200);
    const firstIds = new Set(json<any[]>(first).map((call) => call.id));
    expect(json<any[]>(second).every((call) => !firstIds.has(call.id))).toBe(true);
  });

  it("fails closed on a phone number from another tenant", async () => {
    const other = await signup(app, "call-other@example.com", "Other Calls Org");
    await db.db.insert(phoneNumbers).values({ id: "pn_other", orgId: other.body.organization.id, provider: "twilio", number: "+14155550999", name: "Other" });
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: ownerCookie }, payload: { assistantId, phoneNumberId: "pn_other", customer: { number: "+14155550123" } },
    });
    expect(response.statusCode).toBe(404);
    expect(json<any>(response).error.code).toBe("PHONE_NUMBER_NOT_FOUND");
  });

  it("public API keys need call scopes and their Assistant allowlist also constrains Call creation/read", async () => {
    const keyResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie: ownerCookie },
      payload: { name: "Call key", scopes: ["call:read", "call:write"], allowedAssistants: [assistantId] },
    });
    expect(keyResponse.statusCode).toBe(201);
    const token = json<any>(keyResponse).token as string;
    const created = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/call", headers: { authorization: `Bearer ${token}`, "idempotency-key": "same-text-different-route" }, payload: { transport: { type: "web" }, assistantId },
    });
    expect(created.statusCode).toBe(201);
    const call = json<any>(created);

    const dashboardSameKey = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: ownerCookie, "idempotency-key": "same-text-different-route" }, payload: { transport: { type: "web" }, assistantId },
    });
    expect(dashboardSameKey.statusCode).toBe(201);
    expect(json<any>(dashboardSameKey).id).not.toBe(call.id);
    const fetched = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: `/call/${call.id}`, headers: { authorization: `Bearer ${token}` } });
    expect(fetched.statusCode).toBe(200);

    const secondAssistant = await createPublishedAssistant(app, ownerCookie, "Not allowlisted");
    const hiddenCallResponse = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: ownerCookie }, payload: { transport: { type: "web" }, assistantId: secondAssistant.assistant.id },
    });
    expect(hiddenCallResponse.statusCode).toBe(201);
    const hiddenCall = json<any>(hiddenCallResponse);

    const forbiddenCreate = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/call", headers: { authorization: `Bearer ${token}` }, payload: { transport: { type: "web" }, assistantId: secondAssistant.assistant.id },
    });
    expect(forbiddenCreate.statusCode).toBe(404);

    const list = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/call?limit=100", headers: { authorization: `Bearer ${token}` } });
    expect(list.statusCode).toBe(200);
    expect(json<any[]>(list).some((item) => item.id === hiddenCall.id)).toBe(false);
    expect(list.headers["x-total-count"]).toBeUndefined();
    expect(list.headers["x-next-cursor"]).toBeUndefined();
  });
});
