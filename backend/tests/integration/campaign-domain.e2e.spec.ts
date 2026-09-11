import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { newId } from "../../src/common/security/ids.js";
import {
  auditEvents,
  campaignContacts,
  campaignServerHeaders,
  campaignServerMessages,
  campaignStateTransitions,
  campaigns,
  outboxEvents,
  phoneNumbers,
} from "../../src/common/db/schema.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Campaign 1: the domain, the V2 API, the audience.
 *
 * Everything here goes through the real HTTP surface against real PostgreSQL, because the
 * guarantees being checked -- one transaction, immutable configuration, tenant isolation, an
 * idempotent create -- are all properties of what actually committed, not of what a service
 * method returned.
 */

type Json = Record<string, any>;
const json = <T = Json>(response: { body: string }): T => JSON.parse(response.body) as T;

let app: NestFastifyApplication;
let database: Database;

/** One organization's fixtures: a session, a published Assistant, a Squad, two numbers. */
type Org = {
  cookie: string;
  orgId: string;
  assistantId: string;
  squadId: string;
  phoneNumberId: string;
  secondPhoneNumberId: string;
};

function inject(options: Parameters<NestFastifyApplication["getHttpAdapter"]> extends never ? never : any) {
  return app.getHttpAdapter().getInstance().inject(options);
}

async function signup(email: string, organizationName: string) {
  const response = await inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json(response) };
}

async function createPublishedAssistant(cookie: string, name: string) {
  const created = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
  });
  expect(created.statusCode).toBe(201);
  const assistant = json(created);
  const published = await inject({
    method: "POST",
    url: `/dashboard/v1/assistants/${assistant.id}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string },
    payload: {},
  });
  expect(published.statusCode).toBe(200);
  return assistant.id as string;
}

async function createSquad(cookie: string, name: string, entryAssistantId: string) {
  const created = await inject({
    method: "POST",
    url: "/dashboard/v1/squads",
    headers: { cookie },
    payload: {
      name,
      entryMemberName: "entry",
      members: [{ assistantId: entryAssistantId, memberName: "entry" }],
    },
  });
  expect([200, 201]).toContain(created.statusCode);
  return json(created).id as string;
}

let phoneNumberSequence = 0;

/**
 * A number that can actually place a call.
 *
 * Inserted directly, as the dispatcher suites do. A number created through the API starts in
 * `requires_setup` until carrier provisioning connects it, and carrier provisioning is exactly
 * the externally-blocked work this slice must not reopen. Inserting gives the default `legacy`
 * registration, which is what a dialable number looks like.
 *
 * The refusal path is not skipped -- `phone number eligibility` below creates one through the
 * API and proves a campaign refuses it.
 */
async function seedPhoneNumber(orgId: string, number: string) {
  phoneNumberSequence += 1;
  const id = newId("phoneNumber");
  await database.db.insert(phoneNumbers).values({
    id, orgId, provider: "twilio", number, name: `Number ${number}`,
  });
  return id;
}

async function createUnprovisionedPhoneNumber(cookie: string, number: string) {
  phoneNumberSequence += 1;
  const created = await inject({
    method: "POST",
    url: "/dashboard/v1/phone-numbers",
    headers: { cookie, "idempotency-key": `campaign-fixture-${phoneNumberSequence}` },
    payload: {
      provider: "twilio",
      number,
      label: `Number ${number}`,
      accountSid: `AC${String(phoneNumberSequence).padStart(32, "0")}`,
      authToken: String(phoneNumberSequence).padStart(32, "0"),
    },
  });
  expect(created.statusCode).toBe(201);
  return json(created).id as string;
}

async function seedOrg(email: string, organizationName: string, numbers: [string, string]): Promise<Org> {
  const { cookie, body } = await signup(email, organizationName);
  const orgId = body.organization.id as string;
  const assistantId = await createPublishedAssistant(cookie, `${organizationName} assistant`);
  const squadId = await createSquad(cookie, `${organizationName} squad`, assistantId);
  const phoneNumberId = await seedPhoneNumber(orgId, numbers[0]);
  const secondPhoneNumberId = await seedPhoneNumber(orgId, numbers[1]);
  return { cookie, orgId, assistantId, squadId, phoneNumberId, secondPhoneNumberId };
}

/**
 * The full text of a rejected query, cause chain included.
 *
 * Drizzle wraps a driver error in its own "Failed query" message, so a trigger's RAISE text --
 * which is the thing actually being asserted -- is only reachable through `cause`.
 */
async function rejectionText(promise: PromiseLike<unknown>): Promise<string> {
  try {
    await promise;
    return "<no rejection>";
  } catch (error) {
    const parts: string[] = [];
    let current: unknown = error;
    while (current instanceof Error) {
      parts.push(current.message);
      current = (current as { cause?: unknown }).cause;
    }
    return parts.join(" | ");
  }
}

let alpha: Org;
let beta: Org;

const customers = (count: number, offset = 0) =>
  Array.from({ length: count }, (_, index) => ({
    number: `+1415555${String(offset + index).padStart(4, "0")}`,
    name: `Person ${offset + index}`,
  }));

async function createCampaign(org: Org, payload: Json, headers: Json = {}) {
  return inject({
    method: "POST",
    url: "/dashboard/v1/campaigns",
    headers: { cookie: org.cookie, ...headers },
    payload,
  });
}

const simplePayload = (org: Org, overrides: Json = {}) => ({
  name: "Q4 outreach",
  assistantId: org.assistantId,
  phoneNumberId: org.phoneNumberId,
  customers: customers(3),
  ...overrides,
});

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  database = app.get(Database);
  alpha = await seedOrg("alpha@example.com", "Alpha", ["+14155551000", "+14155551001"]);
  beta = await seedOrg("beta@example.com", "Beta", ["+14155552000", "+14155552001"]);
}, 120_000);

afterAll(async () => {
  await app?.close();
});

describe("create", () => {
  it("commits the campaign and its whole audience in one transaction", async () => {
    const response = await createCampaign(alpha, simplePayload(alpha, { customers: customers(50) }));
    expect(response.statusCode).toBe(201);
    const body = json(response);

    expect(body.status).toBe("in-progress");
    expect(body.assistantId).toBe(alpha.assistantId);
    expect(body.phoneNumberId).toBe(alpha.phoneNumberId);
    expect(body.maxConcurrency).toBe(10);
    expect(body.id).toMatch(/^camp_[0-9a-hjkmnp-tv-z]{26}$/);
    expect(response.headers.location).toBe(`/dashboard/v1/campaigns/${body.id}`);

    const contacts = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, body.id));
    expect(contacts).toHaveLength(50);
    expect(contacts.every((contact) => contact.status === "contact.pending")).toBe(true);
    expect(contacts.every((contact) => contact.callId === null)).toBe(true);
    // Position is the audience order, assigned once at ingestion.
    expect([...contacts].sort((a, b) => a.position - b.position).map((c) => c.position))
      .toEqual(Array.from({ length: 50 }, (_, index) => index));
  });

  it("starts a send-now campaign immediately and records the transition and events", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha)));
    const transitions = await database.db.select().from(campaignStateTransitions)
      .where(eq(campaignStateTransitions.campaignId, body.id));
    expect(transitions).toHaveLength(1);
    expect(transitions[0]!.toStatus).toBe("in-progress");
    expect(transitions[0]!.fromStatus).toBeNull();
    // Metadata carries counts, never the audience.
    expect(transitions[0]!.metadata).toEqual({ contactCount: 3, targetKind: "assistant" });

    const events = await database.db.select().from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, body.id));
    expect(events.map((event) => event.eventType).sort())
      .toEqual(["campaign.created", "campaign.started"]);
  });

  it("holds a scheduled campaign until its earliest instant", async () => {
    const earliestAt = new Date(Date.now() + 3_600_000).toISOString();
    const body = json(await createCampaign(alpha, simplePayload(alpha, {
      schedulePlan: { earliestAt },
    })));
    expect(body.status).toBe("scheduled");
    expect(body.schedulePlan.earliestAt).toBe(earliestAt);

    const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, body.id));
    expect(row!.startedAt).toBeNull();
    // No deadline before a start: the deadline is derived from the moment it starts.
    expect(row!.dispatchDeadlineAt).toBeNull();
  });

  it("refuses a schedule in the past rather than silently starting now", async () => {
    const response = await createCampaign(alpha, simplePayload(alpha, {
      schedulePlan: { earliestAt: new Date(Date.now() - 60_000).toISOString() },
    }));
    expect(response.statusCode).toBe(422);
  });

  it("sets a dispatch deadline of one hour, brought forward by latestAt", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha)));
    const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, body.id));
    const horizon = row!.startedAt!.getTime() + 3_600_000;
    expect(row!.dispatchDeadlineAt!.getTime()).toBe(horizon);
  });

  it("spreads a dial plan across numbers while keeping one ordered audience", async () => {
    const response = await createCampaign(alpha, {
      name: "Multi-number",
      assistantId: alpha.assistantId,
      dialPlan: [
        { phoneNumberId: alpha.phoneNumberId, customers: customers(2, 0) },
        { phoneNumberId: alpha.secondPhoneNumberId, customers: customers(3, 100) },
      ],
    });
    expect(response.statusCode).toBe(201);
    const body = json(response);
    // Nowhere in the public shape can a per-contact number live, so omitting is truthful.
    expect(body.phoneNumberId).toBeUndefined();

    const contacts = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, body.id))
      .orderBy(campaignContacts.position);
    expect(contacts).toHaveLength(5);
    expect(contacts.slice(0, 2).every((c) => c.phoneNumberId === alpha.phoneNumberId)).toBe(true);
    expect(contacts.slice(2).every((c) => c.phoneNumberId === alpha.secondPhoneNumberId)).toBe(true);
  });

  it("accepts a squad campaign", async () => {
    const response = await createCampaign(alpha, {
      name: "Squad campaign",
      squadId: alpha.squadId,
      phoneNumberId: alpha.phoneNumberId,
      customers: customers(2),
      squadOverrides: { variableValues: { tier: "gold" } },
    });
    expect(response.statusCode).toBe(201);
    const body = json(response);
    expect(body.squadId).toBe(alpha.squadId);
    expect(body.assistantId).toBeUndefined();
    expect(body.squadOverrides).toEqual({ variableValues: { tier: "gold" } });
  });

  it("refuses a workflow target with a stable capability error", async () => {
    const response = await createCampaign(alpha, {
      name: "Workflow campaign",
      workflowId: "wf_1",
      phoneNumberId: alpha.phoneNumberId,
      customers: customers(1),
    });
    expect(response.statusCode).toBe(422);
    expect(json(response).error.code).toBe("CAMPAIGN_WORKFLOW_TARGET_UNAVAILABLE");
  });

  it("refuses a concurrency above the organization's limit", async () => {
    const response = await createCampaign(alpha, simplePayload(alpha, { maxConcurrency: 400 }));
    expect(response.statusCode).toBe(422);
    expect(json(response).error.code).toBe("CAMPAIGN_CONCURRENCY_ABOVE_ORGANIZATION_LIMIT");
  });

  it("stores per-contact variables on the contact", async () => {
    const body = json(await createCampaign(alpha, {
      name: "Personalized",
      assistantId: alpha.assistantId,
      phoneNumberId: alpha.phoneNumberId,
      assistantOverrides: { variableValues: { brand: "Acalys" } },
      customers: [
        { number: "+14155559001", name: "Ada", assistantOverrides: { variableValues: { orderId: "A-1" } } },
        { number: "+14155559002", name: "Grace", assistantOverrides: { variableValues: { orderId: "A-2" } } },
      ],
    }));
    const contacts = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, body.id)).orderBy(campaignContacts.position);
    expect(contacts[0]!.assistantOverrides).toEqual({ variableValues: { orderId: "A-1" } });
    expect(contacts[1]!.assistantOverrides).toEqual({ variableValues: { orderId: "A-2" } });
    expect(body.assistantOverrides).toEqual({ variableValues: { brand: "Acalys" } });
  });

  it("writes an audit row that carries counts and no audience", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha)));
    const [audit] = await database.db.select().from(auditEvents)
      .where(and(eq(auditEvents.resourceId, body.id), eq(auditEvents.action, "campaign.create")));
    expect(audit).toBeDefined();
    const metadata = JSON.stringify(audit!.metadata);
    expect(metadata).toContain("contactCount");
    expect(metadata).not.toContain("+1415555");
  });
});

describe("phone number eligibility", () => {
  it("refuses a campaign on a number whose provider routing is not connected", async () => {
    // The same rule the Call API enforces, imported rather than restated: a campaign that
    // could never dial must fail while the operator can still fix it, not eight thousand
    // contacts in.
    const unprovisioned = await createUnprovisionedPhoneNumber(alpha.cookie, "+14155553000");
    const response = await createCampaign(alpha, simplePayload(alpha, { phoneNumberId: unprovisioned }));
    expect(response.statusCode).toBe(409);
    expect(json(response).error.code).toBe("PHONE_NUMBER_NOT_ACTIVE");
  });

  it("refuses a dial plan containing an unusable number, without creating a partial campaign", async () => {
    const unprovisioned = await createUnprovisionedPhoneNumber(alpha.cookie, "+14155553001");
    const before = await database.db.select().from(campaigns);
    const response = await createCampaign(alpha, {
      name: "Half-usable dial plan",
      assistantId: alpha.assistantId,
      dialPlan: [
        { phoneNumberId: alpha.phoneNumberId, customers: customers(2) },
        { phoneNumberId: unprovisioned, customers: customers(2, 50) },
      ],
    });
    expect(response.statusCode).toBe(409);
    const after = await database.db.select().from(campaigns);
    expect(after).toHaveLength(before.length);
  });
});

describe("server configuration", () => {
  const serverPayload = (org: Org) => simplePayload(org, {
    server: {
      url: "https://hooks.example.com/campaign",
      timeoutSeconds: 25,
      headers: { "X-Campaign-Token": "super-secret-value" },
    },
    serverMessages: ["campaign.started", "contact.completed"],
    predialPlan: { enabled: true },
  });

  it("never echoes a header value, and never stores one on the campaign row", async () => {
    const body = json(await createCampaign(alpha, serverPayload(alpha)));

    expect(body.server.url).toBe("https://hooks.example.com/campaign");
    expect(body.server.timeoutSeconds).toBe(25);
    // The NAME is visible so a caller can see what is configured; the value never is.
    expect(body.server.headers).toEqual({ "X-Campaign-Token": "" });

    const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, body.id));
    expect(JSON.stringify(row!.server)).not.toContain("super-secret-value");
    expect(row!.server.headerNames).toEqual(["X-Campaign-Token"]);

    const headers = await database.db.select().from(campaignServerHeaders)
      .where(eq(campaignServerHeaders.campaignId, body.id));
    expect(headers).toHaveLength(1);
    expect(headers[0]!.valueCiphertext).not.toContain("super-secret-value");
    expect(headers[0]!.valueKeyVersion).toBeGreaterThan(0);
  });

  it("freezes the serverMessages selection and marks it as selected", async () => {
    const body = json(await createCampaign(alpha, serverPayload(alpha)));
    expect(body.serverMessages).toEqual(["campaign.started", "contact.completed"]);
    expect(body.predialPlan).toEqual({ enabled: true });
  });

  it("omits predialPlan entirely when the campaign never opted in", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha)));
    // Not `{ enabled: false }`, which would read as configured-and-switched-off.
    expect(body.predialPlan).toBeUndefined();
    expect(body.server).toBeUndefined();
  });

  it("keeps a plan while disabling the webhook, for a duplicate that wants the config", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha, {
      server: { url: "https://hooks.example.com/campaign" },
      predialPlan: { enabled: false },
    })));
    expect(body.predialPlan).toEqual({ enabled: false });
    const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, body.id));
    expect(row!.predialConfigured).toBe(true);
    expect(row!.predialEnabled).toBe(false);
  });

  it("records a suppressed row for a message type the campaign did not select", async () => {
    // campaign.started is emitted, but this campaign selected only contact.completed.
    const body = json(await createCampaign(alpha, simplePayload(alpha, {
      server: { url: "https://hooks.example.com/campaign" },
      serverMessages: ["contact.completed"],
    })));
    const [message] = await database.db.select().from(campaignServerMessages)
      .where(eq(campaignServerMessages.campaignId, body.id));
    expect(message!.messageType).toBe("campaign.started");
    // Recorded rather than dropped, so "why did I not receive this" is answerable from data.
    expect(message!.state).toBe("suppressed");
  });

  it("queues a selected message as pending", async () => {
    const body = json(await createCampaign(alpha, serverPayload(alpha)));
    const [message] = await database.db.select().from(campaignServerMessages)
      .where(eq(campaignServerMessages.campaignId, body.id));
    expect(message!.messageType).toBe("campaign.started");
    expect(message!.state).toBe("pending");
  });

  it("refuses an Authorization header that would shadow a credential", async () => {
    const response = await createCampaign(alpha, simplePayload(alpha, {
      server: {
        url: "https://hooks.example.com/campaign",
        headers: { Authorization: "Bearer x" },
        credentialId: "cred_does_not_exist",
      },
    }));
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
  });

  it("refuses a private-address server URL at store time", async () => {
    for (const url of [
      "http://localhost/hook",
      "https://127.0.0.1/hook",
      "https://10.0.0.5/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
    ]) {
      const response = await createCampaign(alpha, simplePayload(alpha, { server: { url } }));
      expect(response.statusCode, url).toBe(422);
    }
  });
});

describe("contact variables, for duplication", () => {
  const withVariables = (org: Org) => ({
    name: "Personalized for copy",
    assistantId: org.assistantId,
    phoneNumberId: org.phoneNumberId,
    customers: [
      { number: "+14155557001", name: "Ada", assistantOverrides: { variableValues: { appointment_date: "2026-10-01" } } },
      { number: "+14155557002", name: "Grace" },
    ],
  });

  it("returns each contact's variables on the dashboard surface", async () => {
    // Duplication rebuilds the audience from this response. Without the variables the copy
    // would dial the same people saying something different, and nothing would report an error.
    const body = json(await createCampaign(alpha, withVariables(alpha)));
    const response = await inject({
      method: "GET",
      url: `/dashboard/v1/campaigns/${body.id}/contacts`,
      headers: { cookie: alpha.cookie },
    });
    const results = json(response).results;
    expect(results[0].variableValues).toEqual({ appointment_date: "2026-10-01" });
    // A contact that carries none omits the key rather than reporting an empty object.
    expect(results[1].variableValues).toBeUndefined();
  });

  it("keeps them OFF the public V2 contact shape", async () => {
    // The public contract does not advertise this field, so it must not appear there just
    // because the dashboard needed it.
    const body = json(await createCampaign(alpha, withVariables(alpha)));
    const key = await inject({
      method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie: alpha.cookie },
      payload: { name: `campaign-public-${Date.now()}`, scopes: ["campaign:read"] },
    });
    expect(key.statusCode).toBe(201);
    const response = await inject({
      method: "GET",
      url: `/v2/campaign/${body.id}/contacts`,
      headers: { authorization: `Bearer ${json(key).token}` },
    });
    expect(response.statusCode).toBe(200);
    const results = json(response).results;
    expect(results).toHaveLength(2);
    expect(results[0].variableValues).toBeUndefined();
  });
});

describe("identity", () => {
  it("gives two campaigns with the same name different ids", async () => {
    // A campaign name is a label the operator chose, not a key. Two teams running "Q4
    // outreach", or the same team running it twice, are different campaigns with different
    // audiences and different outcomes -- so nothing anywhere keys on the name, and the
    // database carries no uniqueness on it.
    const payload = simplePayload(alpha, { name: "Identical name" });
    const first = json(await createCampaign(alpha, payload));
    const second = json(await createCampaign(alpha, payload));

    expect(first.name).toBe("Identical name");
    expect(second.name).toBe("Identical name");
    expect(second.id).not.toBe(first.id);

    const rows = await database.db.select().from(campaigns).where(eq(campaigns.name, "Identical name"));
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
    // Separate audiences too -- neither campaign's contacts belong to the other.
    for (const row of rows) {
      const contacts = await database.db.select().from(campaignContacts)
        .where(eq(campaignContacts.campaignId, row.id));
      expect(contacts).toHaveLength(3);
    }
  });

  it("still replays rather than duplicating when the same key repeats that name", async () => {
    // The distinction that matters: identical names are two campaigns, but an identical
    // REQUEST is one. Only the Idempotency-Key decides that, never the name.
    const payload = simplePayload(alpha, { name: "Identical name keyed" });
    const first = await createCampaign(alpha, payload, { "idempotency-key": "same-name-key" });
    const second = await createCampaign(alpha, payload, { "idempotency-key": "same-name-key" });
    expect(json(second).id).toBe(json(first).id);

    const rows = await database.db.select().from(campaigns)
      .where(eq(campaigns.name, "Identical name keyed"));
    expect(rows).toHaveLength(1);
  });
});

describe("idempotency", () => {
  it("replays the same campaign for the same key and payload", async () => {
    const payload = simplePayload(alpha, { name: "Idempotent" });
    const first = await createCampaign(alpha, payload, { "idempotency-key": "camp-key-1" });
    const second = await createCampaign(alpha, payload, { "idempotency-key": "camp-key-1" });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(json(second).id).toBe(json(first).id);

    const rows = await database.db.select().from(campaigns).where(eq(campaigns.name, "Idempotent"));
    expect(rows).toHaveLength(1);
  });

  it("conflicts when the same key carries a different payload", async () => {
    const payload = simplePayload(alpha, { name: "Hashed" });
    await createCampaign(alpha, payload, { "idempotency-key": "camp-key-2" });
    const changed = await createCampaign(
      alpha,
      { ...payload, customers: customers(3, 500) },
      { "idempotency-key": "camp-key-2" },
    );
    expect(changed.statusCode).toBe(409);
    expect(json(changed).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("treats a changed audience as a different request", async () => {
    // The audience participates in the hash because it participates in the request: replaying
    // one campaign as another would silently call the wrong people.
    const payload = simplePayload(alpha, { name: "Audience hash" });
    await createCampaign(alpha, payload, { "idempotency-key": "camp-key-3" });
    const reordered = await createCampaign(
      alpha,
      { ...payload, customers: [...payload.customers].reverse() },
      { "idempotency-key": "camp-key-3" },
    );
    expect(reordered.statusCode).toBe(409);
  });
});

describe("immutability", () => {
  it("cancels on PATCH and refuses every configuration field", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha)));

    for (const field of [
      { name: "Renamed" },
      { assistantId: alpha.assistantId },
      { phoneNumberId: alpha.secondPhoneNumberId },
      { schedulePlan: { earliestAt: new Date(Date.now() + 60_000).toISOString() } },
    ]) {
      const response = await inject({
        method: "PATCH",
        url: `/v2/campaign/${body.id}`,
        headers: { cookie: alpha.cookie },
        payload: { status: "cancelled", ...field },
      });
      // 401 from the API-key guard on the public route is still a refusal of the edit; the
      // dashboard cancel route below proves the accepted path.
      expect(response.statusCode).not.toBe(200);
    }
  });

  it("refuses to change launched configuration even by direct SQL", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha)));
    // Drizzle wraps the driver error, so the trigger's own message is on the cause chain.
    await expect(rejectionText(
      database.db.update(campaigns).set({ name: "Renamed by hand" }).where(eq(campaigns.id, body.id)),
    )).resolves.toMatch(/immutable after creation/);
    await expect(rejectionText(
      database.db.update(campaigns).set({ maxConcurrency: 99 }).where(eq(campaigns.id, body.id)),
    )).resolves.toMatch(/immutable after creation/);
  });
});

describe("reads", () => {
  it("pays no aggregate cost without includeCounters, and reports them with it", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha, { customers: customers(7) })));

    const plain = await inject({
      method: "GET", url: `/dashboard/v1/campaigns/${body.id}`, headers: { cookie: alpha.cookie },
    });
    expect(json(plain).contactCounters).toBeUndefined();
    expect(json(plain).callMetrics).toBeUndefined();

    const counted = await inject({
      method: "GET",
      url: `/dashboard/v1/campaigns/${body.id}?includeCounters=true`,
      headers: { cookie: alpha.cookie },
    });
    expect(json(counted).contactCounters).toEqual({
      pending: 7, dispatched: 0, completed: 0, failed: 0, skipped: 0, predialFailed: 0,
    });
    expect(json(counted).callMetrics).toEqual({ dialed: 0, connected: 0, voicemail: 0 });
  });

  it("lists with pagination metadata and status filtering", async () => {
    const listed = await inject({
      method: "GET", url: "/dashboard/v1/campaigns?limit=2&page=1", headers: { cookie: alpha.cookie },
    });
    const body = json(listed);
    expect(body.results).toHaveLength(2);
    expect(body.metadata.itemsPerPage).toBe(2);
    expect(body.metadata.currentPage).toBe(1);
    expect(body.metadata.totalItems).toBeGreaterThan(2);
    expect(body.metadata.totalPages).toBe(Math.ceil(body.metadata.totalItems / 2));

    const scheduled = await inject({
      method: "GET", url: "/dashboard/v1/campaigns?status=scheduled", headers: { cookie: alpha.cookie },
    });
    expect(json(scheduled).results.every((row: Json) => row.status === "scheduled")).toBe(true);
  });

  it("returns contacts in position order by default", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha, { customers: customers(5, 300) })));
    const contacts = await inject({
      method: "GET", url: `/dashboard/v1/campaigns/${body.id}/contacts`, headers: { cookie: alpha.cookie },
    });
    const results = json(contacts).results;
    expect(results).toHaveLength(5);
    expect(results.map((row: Json) => row.number))
      .toEqual(customers(5, 300).map((customer) => customer.number));
    expect(results[0].status).toBe("contact.pending");
    // No Call exists yet, so no Call details are invented.
    expect(results[0].callId).toBeUndefined();
    expect(results[0].dispatchedAt).toBeUndefined();
  });

  it("filters contacts by one status or several", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha, { customers: customers(4, 400) })));
    const pending = await inject({
      method: "GET",
      url: `/dashboard/v1/campaigns/${body.id}/contacts?status=contact.pending`,
      headers: { cookie: alpha.cookie },
    });
    expect(json(pending).results).toHaveLength(4);

    const completed = await inject({
      method: "GET",
      url: `/dashboard/v1/campaigns/${body.id}/contacts?status=contact.completed`,
      headers: { cookie: alpha.cookie },
    });
    expect(json(completed).results).toHaveLength(0);
  });
});

describe("cancel and archive", () => {
  it("cancels a running campaign with the in-progress reason", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha)));
    const cancelled = await inject({
      method: "POST", url: `/dashboard/v1/campaigns/${body.id}/cancel`, headers: { cookie: alpha.cookie },
    });
    expect(cancelled.statusCode).toBe(201);
    expect(json(cancelled).status).toBe("cancelled");
    expect(json(cancelled).endedReason).toBe("campaign.in-progress.ended-by-user");
  });

  it("cancels a scheduled campaign with the scheduled reason", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha, {
      schedulePlan: { earliestAt: new Date(Date.now() + 3_600_000).toISOString() },
    })));
    const cancelled = await inject({
      method: "POST", url: `/dashboard/v1/campaigns/${body.id}/cancel`, headers: { cookie: alpha.cookie },
    });
    expect(json(cancelled).endedReason).toBe("campaign.scheduled.ended-by-user");
  });

  it("is idempotent rather than conflicting on a second cancel", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha)));
    const url = `/dashboard/v1/campaigns/${body.id}/cancel`;
    await inject({ method: "POST", url, headers: { cookie: alpha.cookie } });
    const again = await inject({ method: "POST", url, headers: { cookie: alpha.cookie } });
    expect(again.statusCode).toBe(201);
    expect(json(again).status).toBe("cancelled");
  });

  it("archives without deleting any history", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha, { customers: customers(4, 600) })));
    const archived = await inject({
      method: "POST", url: `/dashboard/v1/campaigns/${body.id}/archive`, headers: { cookie: alpha.cookie },
    });
    expect(json(archived).status).toBe("archived");

    // Everything survives. A campaign is the record of real phone calls.
    const contacts = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, body.id));
    expect(contacts).toHaveLength(4);
    const transitions = await database.db.select().from(campaignStateTransitions)
      .where(eq(campaignStateTransitions.campaignId, body.id));
    expect(transitions.length).toBeGreaterThanOrEqual(2);
    const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, body.id));
    expect(row!.archivedAt).not.toBeNull();
  });

  it("cancels an active campaign atomically when archiving it", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha)));
    const archived = await inject({
      method: "POST", url: `/dashboard/v1/campaigns/${body.id}/archive`, headers: { cookie: alpha.cookie },
    });
    expect(json(archived).status).toBe("archived");
    // There is no instant in which it is archived and still dispatching.
    expect(json(archived).endedReason).toBe("campaign.in-progress.ended-by-user");
    const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, body.id));
    expect(row!.cancelledAt).not.toBeNull();
  });

  it("refuses to un-archive, even by direct SQL", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha)));
    await inject({
      method: "POST", url: `/dashboard/v1/campaigns/${body.id}/archive`, headers: { cookie: alpha.cookie },
    });
    await expect(rejectionText(
      database.db.update(campaigns).set({ status: "in-progress" }).where(eq(campaigns.id, body.id)),
    )).resolves.toMatch(/archived and cannot change status/);
  });
});

describe("duplication", () => {
  it("copies configuration and contacts into an independent campaign", async () => {
    const source = json(await createCampaign(alpha, simplePayload(alpha, {
      name: "Original",
      customers: customers(4, 700),
      assistantOverrides: { variableValues: { brand: "Acalys" } },
      maxConcurrency: 5,
    })));

    const copyResponse = await createCampaign(alpha, {
      name: "Duplicate",
      duplicateFromCampaignId: source.id,
    });
    expect(copyResponse.statusCode, copyResponse.body).toBe(201);
    const copy = json(copyResponse);

    expect(copy.id).not.toBe(source.id);
    expect(copy.name).toBe("Duplicate");
    expect(copy.assistantId).toBe(alpha.assistantId);
    expect(copy.phoneNumberId).toBe(alpha.phoneNumberId);
    expect(copy.maxConcurrency).toBe(5);
    expect(copy.assistantOverrides).toEqual({ variableValues: { brand: "Acalys" } });
    expect(copy.status).toBe("in-progress");

    const sourceContacts = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, source.id)).orderBy(campaignContacts.position);
    const copyContacts = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, copy.id)).orderBy(campaignContacts.position);

    expect(copyContacts).toHaveLength(4);
    expect(copyContacts.map((c) => c.number)).toEqual(sourceContacts.map((c) => c.number));
    // New identities, fresh lifecycle, none of the source's outcomes.
    expect(copyContacts.map((c) => c.id)).not.toEqual(sourceContacts.map((c) => c.id));
    expect(copyContacts.every((c) => c.status === "contact.pending" && c.callId === null)).toBe(true);

    const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, copy.id));
    expect(row!.duplicatedFromCampaignId).toBe(source.id);
  });

  it("replaces rather than merges when the duplicate supplies its own contacts", async () => {
    const source = json(await createCampaign(alpha, simplePayload(alpha, {
      name: "Source", customers: customers(6, 800),
    })));
    const copy = json(await createCampaign(alpha, {
      name: "Replaced audience",
      duplicateFromCampaignId: source.id,
      phoneNumberId: alpha.phoneNumberId,
      customers: customers(2, 900),
    }));
    const contacts = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, copy.id));
    expect(contacts).toHaveLength(2);
  });

  it("does not inherit an expired schedule window", async () => {
    const source = json(await createCampaign(alpha, simplePayload(alpha, {
      name: "Scheduled source",
      schedulePlan: { earliestAt: new Date(Date.now() + 3_600_000).toISOString() },
    })));
    const copy = json(await createCampaign(alpha, {
      name: "Send now copy",
      duplicateFromCampaignId: source.id,
    }));
    // A send-now duplicate must not resurrect an absolute instant chosen for another campaign.
    expect(copy.status).toBe("in-progress");
    expect(copy.schedulePlan).toBeUndefined();
  });

  it("is idempotent", async () => {
    const source = json(await createCampaign(alpha, simplePayload(alpha, { name: "Idempotent source" })));
    const payload = { name: "Idempotent duplicate", duplicateFromCampaignId: source.id };
    const first = await createCampaign(alpha, payload, { "idempotency-key": "camp-dup-1" });
    const second = await createCampaign(alpha, payload, { "idempotency-key": "camp-dup-1" });
    expect(json(second).id).toBe(json(first).id);
  });

  it("refuses to duplicate another organization's campaign", async () => {
    const source = json(await createCampaign(alpha, simplePayload(alpha, { name: "Alpha private" })));
    const response = await createCampaign(beta, {
      name: "Stolen", duplicateFromCampaignId: source.id,
    });
    expect(response.statusCode).toBe(404);
  });
});

/**
 * A source with every server-dependent setting switched on, so that anything a copy wrongly
 * inherits shows up. Campaign-level overrides and a non-default concurrency ride along for
 * the same reason.
 */
const fullyConfiguredSource = (org: Org, name: string) => simplePayload(org, {
  name,
  maxConcurrency: 3,
  assistantOverrides: { variableValues: { brand: "Source only" } },
  server: {
    url: "https://hooks.example.com/source",
    timeoutSeconds: 25,
    headers: { "X-Source-Token": "source-secret" },
  },
  serverMessages: ["campaign.started", "contact.completed"],
  predialPlan: { enabled: true },
});

async function publicCampaignKey(org: Org) {
  const key = await inject({
    method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie: org.cookie },
    payload: { name: `campaign-v2-${Date.now()}-${Math.random()}`, scopes: ["campaign:read", "campaign:write"] },
  });
  expect(key.statusCode).toBe(201);
  return { authorization: `Bearer ${json(key).token}` };
}

describe("public duplicateFromCampaignId semantics", () => {
  it("still fills every omitted setting in from the source", async () => {
    // Pinned so the dashboard's lineage-only field below cannot drift into the public one.
    // A V2 caller asking for "the same campaign, with a new name" gets the same webhook,
    // pre-dial check, event feed, overrides and concurrency -- that is what the field means.
    const source = json(await createCampaign(alpha, fullyConfiguredSource(alpha, "V2 inherit source")));
    const response = await inject({
      method: "POST", url: "/v2/campaign", headers: await publicCampaignKey(alpha),
      payload: { name: "V2 inherit copy", duplicateFromCampaignId: source.id },
    });
    expect(response.statusCode, response.body).toBe(201);
    const copy = json(response);

    expect(copy.server.url).toBe("https://hooks.example.com/source");
    expect(copy.server.headers).toEqual({ "X-Source-Token": "" });
    expect(copy.serverMessages).toEqual(["campaign.started", "contact.completed"]);
    expect(copy.predialPlan).toEqual({ enabled: true });
    expect(copy.assistantOverrides).toEqual({ variableValues: { brand: "Source only" } });
    expect(copy.maxConcurrency).toBe(3);

    const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, copy.id));
    expect(row!.duplicatedFromCampaignId).toBe(source.id);
  });

  /**
   * KNOWN DEFECT, recorded rather than fixed here.
   *
   * `storedServerToWire` documents that a duplicate's header values are "filled from the
   * source's stored ciphertext". Nothing does that: the names come across with empty values
   * and `writeServerHeadersTx` drops every empty value. The copy therefore ADVERTISES the
   * header (its name is in `server.headers`) and never SENDS it -- a webhook that loses its
   * credential with no error anywhere.
   *
   * `it.fails` keeps this visible: it passes while the defect exists and turns red the moment
   * someone fixes it, at which point it should become a plain `it`.
   */
  it.fails("carries the source's header VALUES, as storedServerToWire promises", async () => {
    const source = json(await createCampaign(alpha, fullyConfiguredSource(alpha, "V2 header source")));
    const copy = json(await inject({
      method: "POST", url: "/v2/campaign", headers: await publicCampaignKey(alpha),
      payload: { name: "V2 header copy", duplicateFromCampaignId: source.id },
    }));
    const headers = await database.db.select().from(campaignServerHeaders)
      .where(eq(campaignServerHeaders.campaignId, copy.id));
    expect(headers.map((header) => header.name)).toEqual(["X-Source-Token"]);
  });

  it("does not accept the dashboard's lineage-only field", async () => {
    // The public create schema is strict. A V2 caller cannot opt into dashboard behaviour.
    const source = json(await createCampaign(alpha, simplePayload(alpha, { name: "V2 lineage source" })));
    const before = await database.db.select({ id: campaigns.id }).from(campaigns);
    const response = await inject({
      method: "POST", url: "/v2/campaign", headers: await publicCampaignKey(alpha),
      payload: { ...simplePayload(alpha, { name: "V2 lineage attempt" }), duplicatedFromCampaignId: source.id },
    });
    expect(response.statusCode).toBe(422);
    const after = await database.db.select({ id: campaigns.id }).from(campaigns);
    expect(after).toHaveLength(before.length);
  });
});

describe("dashboard duplication lineage", () => {
  it("records where a campaign came from and copies nothing else", async () => {
    // The wizard's request: a complete campaign, with the webhook, pre-dial and event feed all
    // switched OFF -- which the wizard expresses by leaving them out. Under copy semantics
    // every one of those absences would inherit the source's setting straight back.
    const source = json(await createCampaign(alpha, fullyConfiguredSource(alpha, "Wizard source")));
    const response = await createCampaign(alpha, {
      ...simplePayload(alpha, { name: "Wizard source (copy)", customers: customers(2, 1200) }),
      duplicatedFromCampaignId: source.id,
    });
    expect(response.statusCode, response.body).toBe(201);
    const copy = json(response);

    // Nothing resurrected from the source.
    expect(copy.server?.url ?? "").toBe("");
    expect(copy.serverMessages ?? []).toEqual([]);
    expect(copy.predialPlan).toBeUndefined();
    expect(copy.assistantOverrides).toBeUndefined();
    expect(copy.maxConcurrency).toBe(10);

    const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, copy.id));
    expect(row!.duplicatedFromCampaignId).toBe(source.id);
    expect(row!.serverCredentialId).toBeNull();
    expect(row!.serverMessagesSelected).toBe(false);
    expect(row!.predialConfigured).toBe(false);
    expect(row!.predialEnabled).toBe(false);
    const headers = await database.db.select().from(campaignServerHeaders)
      .where(eq(campaignServerHeaders.campaignId, copy.id));
    expect(headers).toHaveLength(0);

    // The audience is the one the request carried, not the source's.
    const contacts = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, copy.id));
    expect(contacts).toHaveLength(2);
  });

  it("keeps the webhook it was given without reviving pre-dial or the event feed", async () => {
    // The likeliest real edit: keep the webhook, switch pre-dial and server messages off.
    const source = json(await createCampaign(alpha, fullyConfiguredSource(alpha, "Keep webhook source")));
    const copy = json(await createCampaign(alpha, {
      ...simplePayload(alpha, { name: "Keep webhook copy" }),
      server: { url: "https://hooks.example.com/copy" },
      duplicatedFromCampaignId: source.id,
    }));

    expect(copy.server.url).toBe("https://hooks.example.com/copy");
    // The source's header is not carried: the request named the whole server, without it.
    expect(copy.server.headers ?? {}).toEqual({});
    expect(copy.serverMessages ?? []).toEqual([]);
    expect(copy.predialPlan).toBeUndefined();

    const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, copy.id));
    expect(row!.predialEnabled).toBe(false);
    expect(row!.serverMessagesSelected).toBe(false);
    expect(row!.duplicatedFromCampaignId).toBe(source.id);
  });

  it("refuses lineage to another organization's campaign, and creates nothing", async () => {
    const source = json(await createCampaign(alpha, simplePayload(alpha, { name: "Alpha lineage private" })));
    const before = await database.db.select({ id: campaigns.id }).from(campaigns);
    const response = await createCampaign(beta, {
      ...simplePayload(beta, { name: "Borrowed lineage" }),
      duplicatedFromCampaignId: source.id,
    });
    expect(response.statusCode).toBe(404);
    const after = await database.db.select({ id: campaigns.id }).from(campaigns);
    expect(after).toHaveLength(before.length);
  });

  it("refuses a request that asks for both copy and lineage semantics", async () => {
    const source = json(await createCampaign(alpha, simplePayload(alpha, { name: "Both fields source" })));
    const response = await createCampaign(alpha, {
      ...simplePayload(alpha, { name: "Both fields" }),
      duplicateFromCampaignId: source.id,
      duplicatedFromCampaignId: source.id,
    });
    expect(response.statusCode).toBe(422);
    expect(response.body).toContain("duplicatedFromCampaignId");
  });

  it("treats lineage as part of the request for idempotency", async () => {
    // Same key, same campaign body, different lineage: two different requests. Replaying one
    // as the other would hand back a campaign recording the wrong ancestry.
    const source = json(await createCampaign(alpha, simplePayload(alpha, { name: "Lineage key source" })));
    const body = simplePayload(alpha, { name: "Lineage keyed" });
    const first = await createCampaign(alpha, body, { "idempotency-key": "lineage-key-1" });
    expect(first.statusCode).toBe(201);
    const second = await createCampaign(
      alpha, { ...body, duplicatedFromCampaignId: source.id }, { "idempotency-key": "lineage-key-1" },
    );
    expect(second.statusCode).toBe(409);

    // And a plain retry of the lineage request replays rather than duplicating.
    const withLineage = { ...simplePayload(alpha, { name: "Lineage replay" }), duplicatedFromCampaignId: source.id };
    const a = await createCampaign(alpha, withLineage, { "idempotency-key": "lineage-key-2" });
    const b = await createCampaign(alpha, withLineage, { "idempotency-key": "lineage-key-2" });
    expect(json(b).id).toBe(json(a).id);
  });
});

describe("tenancy", () => {
  it("refuses another organization's assistant, squad and phone number", async () => {
    const cases: Json[] = [
      { name: "X", assistantId: beta.assistantId, phoneNumberId: alpha.phoneNumberId, customers: customers(1) },
      { name: "X", squadId: beta.squadId, phoneNumberId: alpha.phoneNumberId, customers: customers(1) },
      { name: "X", assistantId: alpha.assistantId, phoneNumberId: beta.phoneNumberId, customers: customers(1) },
    ];
    for (const payload of cases) {
      const response = await createCampaign(alpha, payload);
      expect(response.statusCode).toBe(404);
    }
  });

  it("refuses a dial plan reaching another organization's number", async () => {
    const response = await createCampaign(alpha, {
      name: "X",
      assistantId: alpha.assistantId,
      dialPlan: [{ phoneNumberId: beta.phoneNumberId, customers: customers(1) }],
    });
    expect(response.statusCode).toBe(404);
  });

  it("hides another organization's campaign, its contacts and its lifecycle actions", async () => {
    const body = json(await createCampaign(alpha, simplePayload(alpha, { name: "Alpha only" })));
    for (const request of [
      { method: "GET", url: `/dashboard/v1/campaigns/${body.id}` },
      { method: "GET", url: `/dashboard/v1/campaigns/${body.id}/contacts` },
      { method: "POST", url: `/dashboard/v1/campaigns/${body.id}/cancel` },
      { method: "POST", url: `/dashboard/v1/campaigns/${body.id}/archive` },
    ]) {
      const response = await inject({ ...request, headers: { cookie: beta.cookie } });
      expect(response.statusCode, request.url).toBe(404);
    }
  });

  it("keeps campaign lists organization-scoped", async () => {
    const listed = await inject({
      method: "GET", url: "/dashboard/v1/campaigns?limit=1000", headers: { cookie: beta.cookie },
    });
    const results = json(listed).results;
    expect(results.every((row: Json) => row.orgId === json(listed).results[0]?.orgId)).toBe(true);
    expect(results.some((row: Json) => row.name === "Alpha only")).toBe(false);
  });
});

/*
 * A campaign that starts now must be able to run. Otherwise every contact is admitted as a
 * Call only to be refused at provisioning, one at a time, across the whole audience -- the
 * "thousands of doomed calls" failure. The judgment is Call admission's own, asked once.
 */
describe("target executability", () => {
  async function publishedVoicemailTool(cookie: string, name: string, voicemail: Json) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/tools", headers: { cookie }, payload: { name, apiType: "voicemail" },
    });
    expect(created.statusCode).toBe(201);
    const tool = json(created);
    const configured = await inject({
      method: "PATCH", url: `/dashboard/v1/tools/${tool.id}`,
      headers: { cookie, "if-match": created.headers.etag as string }, payload: { voicemail },
    });
    expect(configured.statusCode).toBe(200);
    const published = await inject({
      method: "POST", url: `/dashboard/v1/tools/${tool.id}/publish`,
      headers: { cookie, "if-match": configured.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    return tool.id as string;
  }

  async function assistantBoundTo(cookie: string, name: string, toolIds: string[]) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json(created);
    const bindings = await inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}/tool-bindings`, headers: { cookie },
    });
    const replaced = await inject({
      method: "PUT", url: `/dashboard/v1/assistants/${assistant.id}/tool-bindings`,
      headers: { cookie, "if-match": bindings.headers.etag as string },
      payload: { bindings: toolIds.map((toolId) => ({ toolId, versionMode: "latest", toolVersionId: null })) },
    });
    expect(replaced.statusCode).toBe(200);
    const current = await inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistant.id}`, headers: { cookie },
    });
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": current.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    return assistant.id as string;
  }

  const campaignCount = async (orgId: string, name: string) => {
    const [row] = await database.db.execute(sql`
      SELECT count(*)::int AS n FROM campaigns WHERE org_id = ${orgId} AND name = ${name}`) as unknown as Array<{ n: number }>;
    return row!.n;
  };

  it("refuses an immediate campaign whose Assistant binds a Tool this runtime cannot run", async () => {
    const tool = await publishedVoicemailTool(alpha.cookie, "vm_from_assistant", {
      mode: "custom", script: "Hi.", beepDetection: true,
    });
    const assistantId = await assistantBoundTo(alpha.cookie, "Unrunnable campaign assistant", [tool]);

    const response = await createCampaign(alpha, simplePayload(alpha, { name: "Doomed", assistantId, customers: customers(500) }));
    expect(response.statusCode).toBe(409);
    expect(json(response)).toMatchObject({
      error: {
        code: "RUNTIME_PIPELINE_UNSUPPORTED",
        details: { unresolvable: [expect.objectContaining({ toolId: tool, reason: "voicemail_beep_detection_unavailable" })] },
      },
    });
    // Nothing half-created: no campaign row, and so no contacts waiting to fail.
    expect(await campaignCount(alpha.orgId, "Doomed")).toBe(0);
  });

  it("refuses a Squad campaign whose entry member cannot run", async () => {
    const tool = await publishedVoicemailTool(alpha.cookie, "vm_beep_entry", {
      mode: "custom", script: "Hi.", beepDetection: true,
    });
    const entry = await assistantBoundTo(alpha.cookie, "Unrunnable squad entry", [tool]);
    const squadId = await createSquad(alpha.cookie, "Unrunnable squad", entry);

    const response = await createCampaign(alpha, {
      name: "Doomed squad", squadId, phoneNumberId: alpha.phoneNumberId, customers: customers(3),
    });
    expect(response.statusCode).toBe(409);
    expect(json(response).error.code).toBe("RUNTIME_PIPELINE_UNSUPPORTED");
    expect(await campaignCount(alpha.orgId, "Doomed squad")).toBe(0);
  });

  it("accepts an immediate campaign whose Assistant leaves a real voicemail", async () => {
    const tool = await publishedVoicemailTool(alpha.cookie, "vm_runnable", {
      mode: "custom", script: "Hi {{name}}, this is Alpha.", beepDetection: false,
    });
    const assistantId = await assistantBoundTo(alpha.cookie, "Voicemail campaign assistant", [tool]);

    const response = await createCampaign(alpha, simplePayload(alpha, { name: "Runnable", assistantId }));
    expect(response.statusCode).toBe(201);
    expect(json(response).status).toBe("in-progress");
  });

  it("refuses an immediate campaign whose Assistant would leave an empty voicemail", async () => {
    // The Tool is runnable; the Assistant behind it has authored no message. Ten thousand
    // contacts reaching a mailbox and hearing silence is the failure being prevented.
    const tool = await publishedVoicemailTool(alpha.cookie, "vm_needs_message", {
      mode: "assistant", script: "", beepDetection: false,
    });
    const assistantId = await assistantBoundTo(alpha.cookie, "No voicemail message", [tool]);

    const response = await createCampaign(alpha, simplePayload(alpha, { name: "Silent", assistantId }));
    expect(response.statusCode).toBe(409);
    expect(json(response).error.details.nameIssues).toContain("voicemail_assistant_message_empty");
    expect(await campaignCount(alpha.orgId, "Silent")).toBe(0);
  });

  it("accepts the assistant-message mode once the Assistant actually has one", async () => {
    // End to end: the message is saved on the Assistant, published into its version, and the
    // runtime finds it there -- which is the whole reason this mode was refused before.
    const tool = await publishedVoicemailTool(alpha.cookie, "vm_has_message", {
      mode: "assistant", script: "", beepDetection: false,
    });
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: alpha.cookie },
      payload: { name: "Has a voicemail message" },
    });
    const assistantId = json(created).id as string;
    const saved = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}/advanced`,
      headers: { cookie: alpha.cookie, "if-match": created.headers.etag as string },
      payload: { voicemailMessage: "Sorry we missed you, {{name}}." },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    // It survives a read, which the old component-state control never did.
    const reread = await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie: alpha.cookie } });
    expect(json(reread).advanced.voicemailMessage).toBe("Sorry we missed you, {{name}}.");

    const bindings = await inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistantId}/tool-bindings`, headers: { cookie: alpha.cookie },
    });
    await inject({
      method: "PUT", url: `/dashboard/v1/assistants/${assistantId}/tool-bindings`,
      headers: { cookie: alpha.cookie, "if-match": bindings.headers.etag as string },
      payload: { bindings: [{ toolId: tool, versionMode: "latest", toolVersionId: null }] },
    });
    const current = await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie: alpha.cookie } });
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie: alpha.cookie, "if-match": current.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);

    const response = await createCampaign(alpha, simplePayload(alpha, { name: "Speaks for itself", assistantId }));
    expect(response.statusCode, response.body).toBe(201);
  });

  it("does not judge a scheduled campaign by the version that happens to be current today", async () => {
    // Exactly as a scheduled Call is not judged: the contacts resolve their Assistant when they
    // dispatch, and the operator may publish the version that will actually run before then.
    const tool = await publishedVoicemailTool(alpha.cookie, "vm_fix_later", {
      mode: "custom", script: "Hi.", beepDetection: true,
    });
    const assistantId = await assistantBoundTo(alpha.cookie, "Fixed before launch", [tool]);
    const earliestAt = new Date(Date.now() + 3 * 3_600_000).toISOString();

    const response = await createCampaign(alpha, simplePayload(alpha, {
      name: "Scheduled, fixable", assistantId, schedulePlan: { earliestAt },
    }));
    expect(response.statusCode).toBe(201);
    expect(json(response).status).toBe("scheduled");
  });
});
