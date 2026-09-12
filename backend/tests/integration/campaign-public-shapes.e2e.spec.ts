import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { campaignContacts, phoneNumbers } from "../../src/common/db/schema.js";
import { newId } from "../../src/common/security/ids.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { FULL_CAMPAIGN_AUDIENCE_BUDGET } from "../../src/modules/campaigns/campaign.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/*
 * The PUBLIC Campaign surface, driven the way a customer drives it: with an API key.
 *
 * The generated contract returns two shapes. `CampaignSummary` from the V2 reads, and the full
 * `Campaign` -- audience, `calls`, five Call counters -- from V2 create/cancel/archive and from
 * every legacy `/campaign` route. The legacy routes are a compatibility edge over the same
 * domain, so everything here is also a proof that the edge does not diverge from V2.
 */

type Json = Record<string, any>;
function json<T = any>(response: { body: string }): T { return JSON.parse(response.body) as T; }

let app: NestFastifyApplication;
let database: Database;
let cookie: string;
let orgId: string;
let assistantId: string;
let phoneNumberId: string;
let secondPhoneNumberId: string;
let auth: { authorization: string };
let readOnly: { authorization: string };

function inject(options: any) {
  return app.getHttpAdapter().getInstance().inject(options);
}

async function seedPhoneNumber(number: string) {
  const id = newId("phoneNumber");
  await database.db.insert(phoneNumbers).values({ id, orgId, provider: "twilio", number, name: number });
  return id;
}

const customers = (count: number, offset = 0) => Array.from({ length: count }, (_, index) => ({
  number: `+1415666${String(offset + index).padStart(4, "0")}`,
  name: `Person ${offset + index}`,
}));

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  database = app.get(Database);

  const signup = await inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email: "public-shapes@example.com", password: "correct-horse-battery-staple", organizationName: "Public Shapes" },
  });
  expect(signup.statusCode).toBe(201);
  cookie = sessionCookie(signup.headers["set-cookie"]);
  orgId = json(signup).organization.id;

  const created = await inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Public caller" } });
  const published = await inject({
    method: "POST", url: `/dashboard/v1/assistants/${json(created).id}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);
  assistantId = json(created).id;
  phoneNumberId = await seedPhoneNumber("+14156660001");
  secondPhoneNumberId = await seedPhoneNumber("+14156660002");

  const key = await inject({
    method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie },
    payload: { name: "campaign-api", scopes: ["campaign:read", "campaign:write"] },
  });
  expect(key.statusCode).toBe(201);
  auth = { authorization: `Bearer ${json(key).token}` };
  const reader = await inject({
    method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie },
    payload: { name: "campaign-reader", scopes: ["campaign:read"] },
  });
  readOnly = { authorization: `Bearer ${json(reader).token}` };
}, 120_000);

afterAll(async () => { await app?.close(); });

async function create(url: "/v2/campaign" | "/campaign", payload: Json, headers: Json = {}) {
  return inject({ method: "POST", url, headers: { ...auth, ...headers }, payload });
}

describe("V2: full Campaign from mutations, CampaignSummary from reads", () => {
  it("create returns the full Campaign, audience included, in order", async () => {
    const audience = [
      { number: "+14156661001", name: "Ada", externalId: "crm-1", assistantOverrides: { variableValues: { tier: "gold" } } },
      { number: "+14156661002", email: "grace@example.com" },
    ];
    const response = await create("/v2/campaign", { name: "Full shape", assistantId, phoneNumberId, customers: audience });
    expect(response.statusCode).toBe(201);
    const body = json(response);

    expect(body).toMatchObject({
      name: "Full shape", assistantId, phoneNumberId, status: "in-progress",
      customers: audience,
      calls: {},
      callsCounterScheduled: 0, callsCounterQueued: 0, callsCounterInProgress: 0,
      callsCounterEndedVoicemail: 0, callsCounterEnded: 0,
    });
    // The full shape replaces the summary's counters rather than carrying both.
    expect(body).not.toHaveProperty("contactCounters");
    expect(body).not.toHaveProperty("callMetrics");
    // A validator instruction is not a property of the contact.
    expect(body.customers[0]).not.toHaveProperty("numberE164CheckEnabled");
    expect(response.headers.location).toBe(`/v2/campaign/${body.id}`);
  });

  it("reads stay CampaignSummary: no audience, and counters only when asked", async () => {
    const created = json(await create("/v2/campaign", { name: "Summary read", assistantId, phoneNumberId, customers: customers(3) }));

    const plain = json(await inject({ method: "GET", url: `/v2/campaign/${created.id}`, headers: auth }));
    expect(plain).not.toHaveProperty("customers");
    expect(plain).not.toHaveProperty("calls");
    expect(plain).not.toHaveProperty("contactCounters");

    const counted = json(await inject({ method: "GET", url: `/v2/campaign/${created.id}?includeCounters=true`, headers: auth }));
    expect(counted.contactCounters).toMatchObject({ pending: 3 });
  });

  it("?includeCounters=false means false -- it used to switch counters ON", async () => {
    const created = json(await create("/v2/campaign", { name: "Boolean", assistantId, phoneNumberId, customers: customers(1) }));
    const response = await inject({ method: "GET", url: `/v2/campaign/${created.id}?includeCounters=false`, headers: auth });
    expect(response.statusCode).toBe(200);
    expect(json(response)).not.toHaveProperty("contactCounters");

    const list = await inject({ method: "GET", url: "/v2/campaign?includeCounters=false", headers: auth });
    expect(json(list).results[0]).not.toHaveProperty("contactCounters");
    // Anything but the two spellings is refused, not guessed at.
    const vague = await inject({ method: "GET", url: `/v2/campaign/${created.id}?includeCounters=yes`, headers: auth });
    expect(vague.statusCode).toBe(422);
  });

  it("PATCH cancels, refuses every configuration field, and returns the full Campaign", async () => {
    // The pre-existing immutability test sent a session cookie to this API-key route, got a 401
    // and called it a refusal. This one is authenticated, so a refusal is a real one.
    const created = json(await create("/v2/campaign", { name: "Cancel me", assistantId, phoneNumberId, customers: customers(2) }));
    for (const field of [
      { name: "Renamed" },
      { assistantId },
      { phoneNumberId: secondPhoneNumberId },
      { schedulePlan: { earliestAt: new Date(Date.now() + 3_600_000).toISOString() } },
    ]) {
      const refused = await inject({ method: "PATCH", url: `/v2/campaign/${created.id}`, headers: auth, payload: { status: "cancelled", ...field } });
      expect(refused.statusCode, JSON.stringify(field)).toBe(422);
    }
    expect(json(await inject({ method: "GET", url: `/v2/campaign/${created.id}`, headers: auth })).status).toBe("in-progress");

    const cancelled = await inject({ method: "PATCH", url: `/v2/campaign/${created.id}`, headers: auth, payload: { status: "cancelled" } });
    expect(cancelled.statusCode).toBe(200);
    expect(json(cancelled)).toMatchObject({ status: "cancelled", customers: expect.any(Array), calls: {} });
  });

  it("DELETE archives and returns the full Campaign", async () => {
    const created = json(await create("/v2/campaign", { name: "Archive me", assistantId, phoneNumberId, customers: customers(2) }));
    const archived = await inject({ method: "DELETE", url: `/v2/campaign/${created.id}`, headers: auth });
    expect(archived.statusCode).toBe(200);
    expect(json(archived)).toMatchObject({ status: "archived", customers: [expect.any(Object), expect.any(Object)] });
  });

  it("an idempotent replay returns the same campaign, as it stands now", async () => {
    const payload = { name: "Replay", assistantId, phoneNumberId, customers: customers(2) };
    const first = json(await create("/v2/campaign", payload, { "idempotency-key": "shape-replay-1" }));
    await inject({ method: "PATCH", url: `/v2/campaign/${first.id}`, headers: auth, payload: { status: "cancelled" } });
    const replay = await create("/v2/campaign", payload, { "idempotency-key": "shape-replay-1" });
    expect(replay.statusCode).toBe(201);
    expect(json(replay)).toMatchObject({ id: first.id, status: "cancelled", customers: first.customers });
  });
});

describe("the full shape reflects what the campaign actually did", () => {
  it("round-trips a dial plan, entry by entry", async () => {
    const dialPlan = [
      { phoneNumberId, customers: customers(2, 100) },
      { phoneNumberId: secondPhoneNumberId, customers: customers(3, 200) },
    ];
    const response = await create("/v2/campaign", { name: "Two numbers", assistantId, dialPlan });
    expect(response.statusCode).toBe(201);
    const body = json(response);
    expect(body.dialPlan).toEqual(dialPlan);
    expect(body).not.toHaveProperty("customers");
    expect(body).not.toHaveProperty("phoneNumberId");
  });

  it("keys `calls` by the Calls placed, and counts them by their real status and answer", async () => {
    const created = json(await create("/v2/campaign", { name: "Counted", assistantId, phoneNumberId, customers: customers(5, 300) }));
    const contacts = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, created.id)).orderBy(campaignContacts.position);

    // Real Calls, made and moved through the Call domain's own paths -- admission, the state
    // machine, and answer detection -- then linked the way dispatch links them.
    const callService = app.get(CallService);
    const states: Array<{ path: Array<"ringing" | "in-progress" | "ended">; answerKind?: "machine" | "human" }> = [
      { path: [] },                                              // stays queued
      { path: ["ringing"] },
      { path: ["ringing", "in-progress", "ended"], answerKind: "human" },
      { path: ["ringing", "in-progress", "ended"], answerKind: "machine" },
    ];
    const callIds: string[] = [];
    for (const [index, state] of states.entries()) {
      const admitted = await inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
        payload: { assistantId, phoneNumberId, customer: { number: contacts[index]!.number } },
      });
      expect(admitted.statusCode, admitted.body).toBe(201);
      const callId = json(admitted).id as string;
      callIds.push(callId);
      if (state.answerKind) {
        await callService.recordAnswerDetection(orgId, callId, {
          kind: state.answerKind, source: "test-fixture", observedAt: new Date(),
        });
      }
      for (const status of state.path) {
        await database.db.transaction((tx) => callService.transitionTx(tx, orgId, callId, status, {
          actorType: "system", ...(status === "ended" ? { endedReason: "customer-ended-call" } : {}),
        }));
      }
      await database.db.update(campaignContacts)
        .set({ callId, status: "contact.dispatched", dispatchedAt: new Date() })
        .where(eq(campaignContacts.id, contacts[index]!.id));
    }
    // A Call placed by something else must not be counted, however it is linked in spirit.
    expect(json(await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { assistantId, phoneNumberId, customer: { number: "+14156669999" } },
    })).id).toBeTruthy();

    const body = json(await inject({ method: "GET", url: `/campaign/${created.id}`, headers: auth }));
    expect(Object.keys(body.calls).sort()).toEqual([...callIds].sort());
    expect(Object.values(body.calls)).toEqual([{}, {}, {}, {}]);
    expect(body).toMatchObject({
      callsCounterScheduled: 0,
      callsCounterQueued: 1,
      callsCounterInProgress: 1,
      callsCounterEnded: 2,
      // One ended Call a machine answered -- from evidence, not from ended-reason wording.
      callsCounterEndedVoicemail: 1,
    });
  });
});

describe("legacy /campaign", () => {
  it("serves the full Campaign on every route, over the same domain as V2", async () => {
    const created = await create("/campaign", { name: "Legacy", assistantId, phoneNumberId, customers: customers(2, 400) });
    expect(created.statusCode).toBe(201);
    const body = json(created);
    expect(created.headers.location).toBe(`/campaign/${body.id}`);
    expect(body).toMatchObject({ name: "Legacy", customers: customers(2, 400), calls: {} });

    // One domain: the same campaign is visible, identically identified, through V2.
    const viaV2 = json(await inject({ method: "GET", url: `/v2/campaign/${body.id}`, headers: auth }));
    expect(viaV2).toMatchObject({ id: body.id, name: "Legacy", status: body.status });

    const read = json(await inject({ method: "GET", url: `/campaign/${body.id}`, headers: auth }));
    expect(read).toEqual({ ...body, updatedAt: read.updatedAt });

    const listed = json(await inject({ method: "GET", url: `/campaign?id=${body.id}`, headers: auth }));
    expect(listed.metadata).toMatchObject({ totalItems: 1, currentPage: 1 });
    expect(listed.results[0]).toMatchObject({ id: body.id, customers: customers(2, 400) });

    const cancelled = await inject({ method: "PATCH", url: `/campaign/${body.id}`, headers: auth, payload: { status: "cancelled" } });
    expect(json(cancelled)).toMatchObject({ status: "cancelled", customers: expect.any(Array) });
    const archived = await inject({ method: "DELETE", url: `/campaign/${body.id}`, headers: auth });
    expect(json(archived).status).toBe("archived");
  });

  it("does not weaken V2's immutability to fit the legacy DTO", async () => {
    const body = json(await create("/campaign", { name: "Legacy locked", assistantId, phoneNumberId, customers: customers(1, 500) }));
    const renamed = await inject({ method: "PATCH", url: `/campaign/${body.id}`, headers: auth, payload: { name: "Renamed" } });
    expect(renamed.statusCode).toBe(422);
  });

  it("keeps its own idempotency namespace, so one key on both routes is two requests", async () => {
    const payload = { name: "Namespaced", assistantId, phoneNumberId, customers: customers(1, 600) };
    const v2 = json(await create("/v2/campaign", payload, { "idempotency-key": "shared-key" }));
    const legacy = json(await create("/campaign", payload, { "idempotency-key": "shared-key" }));
    expect(legacy.id).not.toBe(v2.id);
  });

  it("never had includeCounters, and refuses it rather than ignoring it", async () => {
    const response = await inject({ method: "GET", url: "/campaign?includeCounters=true", headers: auth });
    expect(response.statusCode).toBe(422);
  });

  it("enforces the same scopes as V2", async () => {
    const refused = await inject({
      method: "POST", url: "/campaign", headers: readOnly,
      payload: { name: "No scope", assistantId, phoneNumberId, customers: customers(1, 700) },
    });
    expect(refused.statusCode).toBe(403);
    expect((await inject({ method: "GET", url: "/campaign", headers: readOnly })).statusCode).toBe(200);
    expect((await inject({ method: "GET", url: "/campaign", headers: { cookie } })).statusCode).toBe(401);
  });

  it("refuses a page whose combined audience is too large, instead of truncating it", async () => {
    // Direct inserts: the budget is five maximum-size campaigns, and building that through the
    // API would spend a minute proving the ceiling rather than the refusal.
    const big = json(await create("/v2/campaign", { name: "Big", assistantId, phoneNumberId, customers: customers(1, 800) }));
    await database.db.execute(sql`
      INSERT INTO campaign_contacts (id, org_id, campaign_id, position, phone_number_id, number)
      SELECT 'camc_bulk_' || g, ${orgId}, ${big.id}, g, ${phoneNumberId}, '+1415777' || lpad(g::text, 4, '0')
      FROM generate_series(1, ${FULL_CAMPAIGN_AUDIENCE_BUDGET}) AS g`).catch(async () => {
      // The audience ceiling is also a database invariant; if it refuses one campaign holding
      // the whole budget, spread the rows over several instead.
      throw new Error("bulk audience fixture refused");
    });

    const response = await inject({ method: "GET", url: `/campaign?id=${big.id}`, headers: auth });
    expect(response.statusCode).toBe(422);
    expect(json(response).error).toMatchObject({
      code: "CAMPAIGN_RESPONSE_AUDIENCE_TOO_LARGE",
      details: { audience: FULL_CAMPAIGN_AUDIENCE_BUDGET + 1, budget: FULL_CAMPAIGN_AUDIENCE_BUDGET },
    });
    // V2's list is unaffected: it serves counters, not audiences.
    expect((await inject({ method: "GET", url: `/v2/campaign?id=${big.id}`, headers: auth })).statusCode).toBe(200);
  });
});
