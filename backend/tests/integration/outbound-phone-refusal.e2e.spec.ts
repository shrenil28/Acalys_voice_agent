import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { calls, campaignCapacityLeases, campaignContacts, campaigns, phoneNumbers } from "../../src/common/db/schema.js";
import { newId } from "../../src/common/security/ids.js";
import { StubCallTransportProvider } from "../../src/modules/calls/adapters/stub-call-transport-provider.js";
import { CALL_TRANSPORT_PROVIDER } from "../../src/modules/calls/call-transport-provider.js";
import { CampaignWorkerConsumer } from "../../src/modules/campaigns/campaign-worker.consumer.js";
import { createIntegrationApp, createIntegrationAppWith, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Production readiness R4 (owner decision, 15 September 2026): outbound phone Calls are refused while the
 * deployment's Call transport cannot dial. The LiveKit transport provisions a runtime room and never creates
 * an outbound SIP participant, so without this an outbound phone Call -- and every phone Campaign -- was
 * admitted and dispatched and never rang anyone.
 *
 * `cannotDial` is a deployment like every real one today. `canDial` stands in for the time before this
 * change, to create a Campaign that is already running when the refusal arrives.
 */

type Json = Record<string, any>;
const json = <T = Json>(response: { body: string }): T => JSON.parse(response.body) as T;

let cannotDial: NestFastifyApplication;
let canDial: NestFastifyApplication;
let database: Database;
let cookie = "";
let orgId = "";
let assistantId = "";
let phoneNumberId = "";

const inject = (app: NestFastifyApplication, options: any) => app.getHttpAdapter().getInstance().inject(options);

const customers = (count: number, offset: number) =>
  Array.from({ length: count }, (_, index) => ({ number: `+1415556${String(offset + index).padStart(4, "0")}` }));

async function callCount(): Promise<number> {
  return (await database.db.select({ id: calls.id }).from(calls).where(eq(calls.orgId, orgId))).length;
}

beforeAll(async () => {
  await recreateTestDatabase();
  cannotDial = await createIntegrationAppWith([
    { token: CALL_TRANSPORT_PROVIDER, value: new StubCallTransportProvider({ outboundPhone: "unsupported" }) },
  ]);
  canDial = await createIntegrationApp();
  database = cannotDial.get(Database);

  const signup = await inject(cannotDial, {
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email: "outbound-refusal@example.com", password: "correct-horse-battery-staple", organizationName: "Outbound Refusal" },
  });
  expect(signup.statusCode).toBe(201);
  cookie = sessionCookie(signup.headers["set-cookie"]);
  orgId = json(signup).organization.id;

  const created = await inject(cannotDial, { method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Outbound refusal assistant" } });
  assistantId = json(created).id;
  const published = await inject(cannotDial, {
    method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);

  // A dialable `legacy` registration, exactly as the Campaign specs use: the number is not what is refused.
  phoneNumberId = newId("phoneNumber");
  await database.db.insert(phoneNumbers).values({ id: phoneNumberId, orgId, provider: "twilio", number: "+14155556000", name: "Refusal number" });
}, 120_000);

afterAll(async () => {
  await cannotDial?.close();
  await canDial?.close();
});

describe("a deployment whose transport cannot dial", () => {
  it("refuses an outbound phone Call, and a batch, without writing a Call", async () => {
    const before = await callCount();

    const single = await inject(cannotDial, {
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { assistantId, phoneNumberId, customer: { number: "+14155556101" } },
    });
    expect(single.statusCode).toBe(422);
    expect(json(single).error).toMatchObject({ code: "OUTBOUND_PHONE_CALLS_UNAVAILABLE" });
    expect(json(single).error.message).toMatch(/web calls and inbound phone calls are unaffected/i);

    const batch = await inject(cannotDial, {
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { assistantId, phoneNumberId, customers: customers(2, 200) },
    });
    expect(batch.statusCode).toBe(422);
    expect(json(batch).error.code).toBe("OUTBOUND_PHONE_CALLS_UNAVAILABLE");

    expect(await callCount()).toBe(before);
  });

  it("refuses before resolving the number, so a missing number cannot reveal whether it exists", async () => {
    const response = await inject(cannotDial, {
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { assistantId, phoneNumberId: "pn_does_not_exist", customer: { number: "+14155556102" } },
    });
    expect(response.statusCode).toBe(422);
    expect(json(response).error.code).toBe("OUTBOUND_PHONE_CALLS_UNAVAILABLE");
  });

  it("still admits a web Call", async () => {
    const response = await inject(cannotDial, {
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, assistantId },
    });
    expect(response.statusCode).toBe(201);
    expect(json(response).type).toBe("webCall");
  });

  it("refuses a phone Campaign at creation, before anything is stored", async () => {
    const response = await inject(cannotDial, {
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: { name: "Refused campaign", assistantId, phoneNumberId, customers: customers(2, 300) },
    });
    expect(response.statusCode).toBe(422);
    expect(json(response).error.code).toBe("OUTBOUND_PHONE_CALLS_UNAVAILABLE");
    const stored = await database.db.select({ id: campaigns.id }).from(campaigns)
      .where(and(eq(campaigns.orgId, orgId), eq(campaigns.name, "Refused campaign")));
    expect(stored).toHaveLength(0);
  });

  it("reports outbound dialing as unavailable, with its blocker, on /capabilities", async () => {
    const response = await inject(cannotDial, { method: "GET", url: "/capabilities" });
    expect(response.statusCode).toBe(200);
    expect(json(response)).toMatchObject({ outboundPhone: "unavailable" });
    expect(json(response).blockers).toContain("outbound_phone_transport_not_implemented");
  });
});

describe("a phone Campaign that was already running when dialing was refused", () => {
  it("ends each contact without a Call and releases its slot, rather than retrying forever", async () => {
    const created = await inject(canDial, {
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: { name: "Running before refusal", assistantId, phoneNumberId, customers: customers(3, 400) },
    });
    expect(created.statusCode, created.body).toBe(201);
    const campaignId = json(created).id as string;
    const before = await callCount();

    // The worker of the deployment that cannot dial takes the campaign's contacts.
    await cannotDial.get(CampaignWorkerConsumer).runOnce("refusal-worker");

    const contacts = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, campaignId)).orderBy(campaignContacts.position);
    expect(contacts).toHaveLength(3);
    for (const contact of contacts) {
      expect(contact.status).toBe("contact.skipped");
      expect(contact.endedReason).toBe("campaign.outbound-phone.unavailable");
      expect(contact.callId).toBeNull();
    }
    expect(await callCount()).toBe(before);

    const leases = await database.db.select().from(campaignCapacityLeases).where(eq(campaignCapacityLeases.campaignId, campaignId));
    expect(leases.length).toBeGreaterThan(0);
    for (const lease of leases) {
      expect(lease.releasedAt).not.toBeNull();
      expect(lease.releaseReason).toBe("outbound_phone_unavailable");
    }

    // A second tick finds nothing left to try: the contacts are terminal, not pending again.
    await cannotDial.get(CampaignWorkerConsumer).runOnce("refusal-worker");
    const after = await database.db.select({ status: campaignContacts.status }).from(campaignContacts)
      .where(eq(campaignContacts.campaignId, campaignId));
    expect(after.every((contact) => contact.status === "contact.skipped")).toBe(true);
    expect(await callCount()).toBe(before);
  });
});
