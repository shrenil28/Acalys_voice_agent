import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { assistants, calls, phoneNumbers } from "../../src/common/db/schema.js";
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
  return assistant;
}

async function createWeb(app: NestFastifyApplication, cookie: string, assistantId: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/calls", headers: { cookie }, payload: { transport: { type: "web" }, assistantId },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

async function createOutbound(app: NestFastifyApplication, cookie: string, assistantId: string, phoneNumberId: string, number: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/calls", headers: { cookie }, payload: { assistantId, phoneNumberId, customer: { number } },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

async function createScheduled(app: NestFastifyApplication, cookie: string, assistantId: string, phoneNumberId: string, number: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/calls", headers: { cookie }, payload: {
      assistantId, phoneNumberId, customer: { number }, schedulePlan: { earliestAt: new Date(Date.now() + 3_600_000).toISOString() },
    },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

describe.sequential("Dashboard Calls querying", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let service: CallService;
  let cookie = "";
  let orgId = "";
  let assistantId = "";
  const phoneNumberId = "pn_query_owned";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    service = app.get(CallService);
    const owner = await signup(app, "calls-query-owner@example.com", "Calls Query Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    assistantId = (await createPublishedAssistant(app, cookie, "Historical Query Assistant")).id;
    await db.db.insert(phoneNumbers).values({ id: phoneNumberId, orgId, provider: "twilio", number: "+14155551000", name: "Historical Query Number" });
  });

  afterAll(async () => { await app?.close(); });

  it("filters exact id, Assistant, Phone Number, status, type, customer phone and ended reason", async () => {
    const web = await createWeb(app, cookie, assistantId);
    const outbound = await createOutbound(app, cookie, assistantId, phoneNumberId, "+14155551001");
    await service.transition(orgId, outbound.id, "ended", { actorType: "worker", actorId: "query-test", endedReason: "customer-ended-call" });

    const exact = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: `/dashboard/v1/calls?id=${encodeURIComponent(web.id)}`, headers: { cookie } });
    expect(exact.statusCode).toBe(200);
    expect(json<any[]>(exact).map((call) => call.id)).toEqual([web.id]);

    const filtered = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/calls?assistantIds=${encodeURIComponent(assistantId)}&phoneNumberIds=${encodeURIComponent(phoneNumberId)}&statuses=ended&types=outboundPhoneCall&customerPhone=${encodeURIComponent("+14155551001")}&endedReasons=customer-ended-call`,
      headers: { cookie },
    });
    expect(filtered.statusCode).toBe(200);
    expect(json<any[]>(filtered).map((call) => call.id)).toEqual([outbound.id]);
  });

  it("applies real created/start ranges, cost/duration bounds and deterministic server sorting", async () => {
    const first = await createWeb(app, cookie, assistantId);
    const second = await createWeb(app, cookie, assistantId);
    await db.db.update(calls).set({ costMicros: 2_000_000 }).where(eq(calls.id, first.id));
    await db.db.update(calls).set({ costMicros: 7_000_000 }).where(eq(calls.id, second.id));
    await service.transition(orgId, first.id, "in-progress", { actorType: "worker", actorId: "query-test" });
    await service.transition(orgId, first.id, "ended", { actorType: "worker", actorId: "query-test", endedReason: "completed" });

    const [stored] = await db.db.select().from(calls).where(eq(calls.id, first.id)).limit(1);
    expect(stored?.startedAt).toBeTruthy();
    const started = stored!.startedAt!.toISOString();
    const startedFloor = new Date(stored!.startedAt!.getTime() - 1000).toISOString();
    const startedCeil = new Date(stored!.startedAt!.getTime() + 1000).toISOString();

    const byStarted = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?startedAtGe=${encodeURIComponent(startedFloor)}&startedAtLe=${encodeURIComponent(startedCeil)}&durationMin=0&sortBy=startedAt&sortDir=asc`, headers: { cookie },
    });
    expect(byStarted.statusCode).toBe(200);
    expect(json<any[]>(byStarted).some((call) => call.id === first.id && call.startedAt === started)).toBe(true);

    const byCost = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/dashboard/v1/calls?costMin=2&costMax=7&sortBy=cost&sortDir=desc&limit=100", headers: { cookie } });
    expect(byCost.statusCode).toBe(200);
    const rows = json<any[]>(byCost).filter((call) => call.id === first.id || call.id === second.id);
    expect(rows.map((call) => call.id)).toEqual([second.id, first.id]);
  });

  it("paginates nullable startedAt values without skipping or duplicating the NULL tail and rejects cursor/filter reuse", async () => {
    const startedCall = await createWeb(app, cookie, assistantId);
    await service.transition(orgId, startedCall.id, "in-progress", { actorType: "worker", actorId: "cursor-test" });
    const nullOne = await createWeb(app, cookie, assistantId);
    const nullTwo = await createWeb(app, cookie, assistantId);

    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 8; page += 1) {
      const response = await app.getHttpAdapter().getInstance().inject({
        method: "GET", url: `/dashboard/v1/calls?sortBy=startedAt&sortDir=desc&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      const items = json<any[]>(response);
      if (!items.length) break;
      expect(seen.has(items[0]!.id)).toBe(false);
      seen.add(items[0]!.id);
      cursor = response.headers["x-next-cursor"] as string | undefined;
      if (!cursor) break;
    }
    expect(seen.has(startedCall.id)).toBe(true);
    expect(seen.has(nullOne.id)).toBe(true);
    expect(seen.has(nullTwo.id)).toBe(true);

    const first = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/dashboard/v1/calls?sortBy=createdAt&limit=1", headers: { cookie } });
    const mismatch = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?sortBy=createdAt&limit=1&statuses=ended&cursor=${encodeURIComponent(first.headers["x-next-cursor"] as string)}`, headers: { cookie },
    });
    expect(mismatch.statusCode).toBe(400);
    expect(json<any>(mismatch).error.code).toBe("CURSOR_QUERY_MISMATCH");

    const malformed = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/dashboard/v1/calls?cursor=not-a-valid-cursor", headers: { cookie } });
    expect(malformed.statusCode).toBe(400);
  });

  it("returns soft-deleted historical Assistants/Phone Numbers as searchable filter options", async () => {
    const historical = await createOutbound(app, cookie, assistantId, phoneNumberId, "+14155551022");
    expect(historical.id).toBeTruthy();
    await db.db.update(assistants).set({ deletedAt: new Date() }).where(and(eq(assistants.orgId, orgId), eq(assistants.id, assistantId)));
    await db.db.update(phoneNumbers).set({ deletedAt: new Date() }).where(and(eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, phoneNumberId)));

    const assistantOptions = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/dashboard/v1/logs/calls/filter-options?kind=assistant&q=Historical&limit=1", headers: { cookie } });
    expect(assistantOptions.statusCode).toBe(200);
    expect(json<any[]>(assistantOptions)).toContainEqual(expect.objectContaining({ id: assistantId, deleted: true }));

    const phoneOptions = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/dashboard/v1/logs/calls/filter-options?kind=phoneNumber&q=14155551000&limit=1", headers: { cookie } });
    expect(phoneOptions.statusCode).toBe(200);
    expect(json<any[]>(phoneOptions)).toContainEqual(expect.objectContaining({ id: phoneNumberId, deleted: true }));
  });

  it("keeps tenant queries isolated and the public /call surface narrow", async () => {
    const other = await signup(app, "calls-query-other@example.com", "Calls Query Other Org");
    const otherAssistant = await createPublishedAssistant(app, other.cookie, "Other Tenant Assistant");
    const otherCall = await createWeb(app, other.cookie, otherAssistant.id);

    const dashboard = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: `/dashboard/v1/calls?id=${encodeURIComponent(otherCall.id)}`, headers: { cookie } });
    expect(dashboard.statusCode).toBe(200);
    expect(json<any[]>(dashboard)).toEqual([]);

    const key = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie }, payload: { name: "Query key", scopes: ["call:read"] },
    });
    expect(key.statusCode).toBe(201);
    const token = json<any>(key).token as string;

    const dashboardOnly = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: "/call?statuses=queued", headers: { authorization: `Bearer ${token}` } });
    expect([400, 422]).toContain(dashboardOnly.statusCode);

    const publicList = await app.getHttpAdapter().getInstance().inject({ method: "GET", url: `/call?assistantId=${encodeURIComponent(assistantId)}&limit=1000`, headers: { authorization: `Bearer ${token}` } });
    expect(publicList.statusCode).toBe(200);
    expect(publicList.headers["x-next-cursor"]).toBeUndefined();
    expect(publicList.headers["x-total-count"]).toBeUndefined();
    expect(json<any[]>(publicList).some((call) => call.id === otherCall.id)).toBe(false);
  });
});
