import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  callDispatchJobs,
  calls,
  campaignCapacityLeases,
  campaignContacts,
  campaignServerMessageDeliveries,
  campaignServerMessages,
  campaigns,
  organizationConcurrencyLimits,
  outboxEvents,
  phoneNumbers,
} from "../../src/common/db/schema.js";
import { newId } from "../../src/common/security/ids.js";
import { CampaignCapacityService } from "../../src/modules/campaigns/campaign-capacity.service.js";
import { CampaignDispatchService } from "../../src/modules/campaigns/campaign-dispatch.service.js";
import { CampaignLifecycleService } from "../../src/modules/campaigns/campaign-lifecycle.service.js";
import { PREDIAL_CLIENT, type PredialOutcome } from "../../src/modules/campaigns/campaign-predial.client.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { OAUTH_TOKEN_CLIENT } from "../../src/modules/credentials/oauth-token.client.js";
import { WEBHOOK_SENDER, type WebhookDeliveryResult } from "../../src/modules/webhooks/webhook-sender.js";
import { CampaignService } from "../../src/modules/campaigns/campaign.service.js";
import { CampaignWorkerConsumer } from "../../src/modules/campaigns/campaign-worker.consumer.js";
import { CampaignServerMessagePublisher } from "../../src/modules/campaigns/campaign-server-message.publisher.js";
import { createIntegrationAppWith, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Campaign 2 and 3: the scheduler, DB-authoritative concurrency, pre-dial, and the
 * exactly-once Contact -> Call seam.
 *
 * Nothing here is proven by sleeping. Concurrency is proven by running real workers against
 * real PostgreSQL and counting what committed; races are forced by interleaving transactions
 * and letting the database order them.
 */

type Json = Record<string, any>;
const json = <T = Json>(response: { body: string }): T => JSON.parse(response.body) as T;

let app: NestFastifyApplication;
let database: Database;
let campaignService: CampaignService;
let dispatchService: CampaignDispatchService;
let lifecycle: CampaignLifecycleService;
let capacity: CampaignCapacityService;
let worker: CampaignWorkerConsumer;
let callService: CallService;

/** A pre-dial client under the test's control. The network is not the thing being tested. */
const predial = {
  outcome: { decision: "eligible" } as PredialOutcome,
  calls: [] as Array<{ url: string; body: string; headers: Record<string, string> }>,
  async ask(input: { url: string; body: string; headers: Record<string, string> }) {
    this.calls.push(input);
    return this.outcome;
  },
};

const webhook = {
  outcome: { outcome: "delivered", statusCode: 204 } as WebhookDeliveryResult,
  calls: [] as Array<{ url: string; body: string; headers: Record<string, string> }>,
  async send(input: { url: string; body: string; headers: Record<string, string> }) {
    this.calls.push(input);
    return this.outcome;
  },
};

const oauth = {
  calls: [] as Array<{ clientId: string; clientSecret: string; scope: string }>,
  async acquire(input: { clientId: string; clientSecret: string; scope: string }) {
    this.calls.push(input);
    return { accessToken: "campaign-access-token", tokenType: "Bearer", expiresInSeconds: 300 };
  },
};

let cookie: string;
let orgId: string;
let assistantId: string;
let phoneNumberId: string;

function inject(options: any) {
  return app.getHttpAdapter().getInstance().inject(options);
}

const customers = (count: number, offset = 0) =>
  Array.from({ length: count }, (_, index) => ({
    number: `+1415555${String(offset + index).padStart(4, "0")}`,
    name: `Person ${offset + index}`,
  }));

async function createCampaign(payload: Json) {
  const response = await inject({
    method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie }, payload,
  });
  expect(response.statusCode, response.body).toBe(201);
  return json(response);
}

const simple = (overrides: Json = {}) => ({
  name: "Orchestration",
  assistantId,
  phoneNumberId,
  customers: customers(3),
  ...overrides,
});

/** Drive one worker tick deterministically. */
const tick = (workerId = "test-worker-1") => worker.runOnce(workerId);

async function contactsOf(campaignId: string) {
  return database.db.select().from(campaignContacts)
    .where(eq(campaignContacts.campaignId, campaignId))
    .orderBy(campaignContacts.position);
}

async function campaignRow(campaignId: string) {
  const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, campaignId));
  return row!;
}

/**
 * End a Call through the Call domain's OWN transition, so reconciliation sees real terminal
 * truth.
 *
 * Not a hand-written UPDATE. The Call domain enforces that a Call's status matches its
 * append-only transition history and that its dispatch job stays consistent, and a test that
 * wrote around those would be reconciling against a state the platform can never actually
 * produce.
 */
async function endCall(callId: string, endedReason: string, options: {
  /** Whether something picked up. A no-answer leaves `startedAt` null. */
  answered?: boolean;
  /**
   * Whether the Call ever rang.
   *
   * The contact outcome reads the Call's own transition history, so a test simulating a Call
   * that never reached the network has to say so rather than relying on its ended reason.
   */
  reachedNetwork?: boolean;
} = {}) {
  const answered = options.answered ?? endedReason !== "customer-did-not-answer";
  const reachedNetwork = options.reachedNetwork ?? true;
  // A Call that reached the network rang first. That transition is the evidence the contact
  // outcome reads, so the fixture produces it through the Call's own state machine.
  if (reachedNetwork) {
    await database.db.transaction(async (tx) => {
      await callService.transitionTx(tx, orgId, callId, "ringing", {
        actorType: "system", reason: "test.ringing",
      });
    });
  }
  await database.db.transaction(async (tx) => {
    await tx.update(callDispatchJobs).set({ state: "cancelled" })
      .where(eq(callDispatchJobs.callId, callId));
    await callService.transitionTx(tx, orgId, callId, "ended", {
      actorType: "system",
      reason: "test.call_terminal",
      endedReason,
    });
    // `startedAt` is what makes a Call count as answered, so a no-answer leaves it null.
    if (answered) {
      await tx.update(calls).set({ startedAt: new Date() }).where(eq(calls.id, callId));
    }
  });
}

/**
 * Tick until a condition holds, or give up.
 *
 * Used only where the thing under test is genuinely time-based -- a scheduled campaign's start
 * instant. `schedule_earliest_at` is immutable by database trigger (which is the product
 * requirement), so the clock cannot be moved and the campaign is created with a start a second
 * or so away instead. This converges rather than sleeping a fixed amount, so it is neither
 * flaky nor slower than it needs to be.
 *
 * Concurrency and race guarantees elsewhere in this file are never proven this way.
 */
async function tickUntil(
  predicate: () => Promise<boolean>,
  options: { timeoutMs?: number; workerId?: string } = {},
): Promise<boolean> {
  const deadline = Date.now() + (options.timeoutMs ?? 10_000);
  while (Date.now() < deadline) {
    await tick(options.workerId);
    if (await predicate()) return true;
    await new Promise<void>((resolve) => { setTimeout(resolve, 100); });
  }
  return false;
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationAppWith([
    { token: PREDIAL_CLIENT, value: predial },
    { token: WEBHOOK_SENDER, value: webhook },
    { token: OAUTH_TOKEN_CLIENT, value: oauth },
  ]);
  database = app.get(Database);
  campaignService = app.get(CampaignService);
  dispatchService = app.get(CampaignDispatchService);
  lifecycle = app.get(CampaignLifecycleService);
  capacity = app.get(CampaignCapacityService);
  worker = app.get(CampaignWorkerConsumer);
  callService = app.get(CallService);

  const signup = await inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email: "orch@example.com", password: "correct-horse-battery-staple", organizationName: "Orch" },
  });
  cookie = sessionCookie(signup.headers["set-cookie"]);
  orgId = json(signup).organization.id;

  const created = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Orchestration assistant" },
  });
  assistantId = json(created).id;
  const published = await inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);

  // Inserted directly for a `legacy` registration -- a dialable number. Carrier provisioning
  // is the externally-blocked work this slice does not reopen.
  phoneNumberId = newId("phoneNumber");
  await database.db.insert(phoneNumbers).values({
    id: phoneNumberId, orgId, provider: "twilio", number: "+14155551000", name: "Orchestration number",
  });
}, 120_000);

beforeEach(() => {
  predial.outcome = { decision: "eligible" };
  predial.calls = [];
  webhook.outcome = { outcome: "delivered", statusCode: 204 };
  webhook.calls = [];
  oauth.calls = [];
});

afterAll(async () => {
  await app?.close();
});

describe("the exactly-once Contact -> Call seam", () => {
  it("creates exactly one ordinary Call per eligible contact", async () => {
    const campaign = await createCampaign(simple({ customers: customers(3, 100) }));
    await tick();

    const contacts = await contactsOf(campaign.id);
    expect(contacts.every((contact) => contact.status === "contact.dispatched")).toBe(true);
    expect(contacts.every((contact) => contact.callId !== null)).toBe(true);
    // One Call each, and no two contacts sharing one.
    expect(new Set(contacts.map((contact) => contact.callId)).size).toBe(3);

    for (const contact of contacts) {
      const [call] = await database.db.select().from(calls).where(eq(calls.id, contact.callId!));
      expect(call).toBeDefined();
      // An ORDINARY Call: same type, same target, and it owns a dispatch job like any other.
      expect(call!.type).toBe("outboundPhoneCall");
      expect(call!.assistantId).toBe(assistantId);
      expect(call!.status).toBe("queued");
      const [job] = await database.db.select().from(callDispatchJobs).where(eq(callDispatchJobs.callId, call!.id));
      expect(job).toBeDefined();
    }
  });

  it("does not eagerly create Calls at launch", async () => {
    const campaign = await createCampaign(simple({ customers: customers(5, 200) }));
    // Created, not dispatched. Ten thousand contacts must not become ten thousand Calls the
    // moment somebody presses Launch.
    const contacts = await contactsOf(campaign.id);
    expect(contacts.every((contact) => contact.status === "contact.pending")).toBe(true);
    expect(contacts.every((contact) => contact.callId === null)).toBe(true);
  });

  it("carries campaign and contact variables into the Call the runtime will read", async () => {
    const campaign = await createCampaign({
      name: "Variables",
      assistantId,
      phoneNumberId,
      assistantOverrides: { variableValues: { brand: "Acalys", tier: "standard" } },
      customers: [{
        number: "+14155550300",
        name: "Ada",
        assistantOverrides: { variableValues: { tier: "gold", orderId: "A-7" } },
      }],
    });
    await tick();

    const [contact] = await contactsOf(campaign.id);
    const [call] = await database.db.select().from(calls).where(eq(calls.id, contact!.callId!));
    const values = (call!.assistantOverrides as Json).variableValues;
    // Contact wins over campaign, campaign fills the rest, and the name is available as {{name}}.
    expect(values).toEqual({ brand: "Acalys", tier: "gold", orderId: "A-7", name: "Ada" });
  });

  it("is idempotent under repeated ticks", async () => {
    const campaign = await createCampaign(simple({ customers: customers(2, 400) }));
    await tick();
    const first = await contactsOf(campaign.id);
    await tick();
    await tick();
    const again = await contactsOf(campaign.id);
    expect(again.map((c) => c.callId)).toEqual(first.map((c) => c.callId));
    const [totals] = await database.db.select({ total: sql<number>`count(*)::int` })
      .from(calls).where(eq(calls.orgId, orgId));
    expect(totals!.total).toBeGreaterThan(0);
  });

  it("refuses to link one Call to two contacts, at the database level", async () => {
    const campaign = await createCampaign(simple({ customers: customers(2, 500) }));
    await tick();
    const contacts = await contactsOf(campaign.id);
    await expect(
      database.db.update(campaignContacts).set({ callId: contacts[0]!.callId })
        .where(eq(campaignContacts.id, contacts[1]!.id)),
    ).rejects.toThrow();
  });
});

describe("campaign concurrency", () => {
  it("never exceeds maxConcurrency, and frees the slot when the Call ends", async () => {
    const campaign = await createCampaign(simple({ customers: customers(5, 600), maxConcurrency: 2 }));

    await tick();
    let contacts = await contactsOf(campaign.id);
    expect(contacts.filter((c) => c.status === "contact.dispatched")).toHaveLength(2);
    expect(await dispatchService.activeSlots(campaign.id)).toBe(2);
    expect((await campaignRow(campaign.id)).activeSlotCount).toBe(2);

    // More ticks change nothing while the slots are held.
    await tick();
    await tick();
    contacts = await contactsOf(campaign.id);
    expect(contacts.filter((c) => c.status === "contact.dispatched")).toHaveLength(2);

    // End one call; exactly one more contact may go.
    const dispatched = contacts.filter((c) => c.callId);
    await endCall(dispatched[0]!.callId!, "customer-ended-call");
    await tick();

    contacts = await contactsOf(campaign.id);
    expect(contacts.filter((c) => c.status === "contact.completed")).toHaveLength(1);
    expect(contacts.filter((c) => c.status === "contact.dispatched")).toHaveLength(2);
    expect(await dispatchService.activeSlots(campaign.id)).toBe(2);
  });

  it("gives one remaining slot to exactly one of two workers running concurrently", async () => {
    const campaign = await createCampaign(simple({ customers: customers(6, 700), maxConcurrency: 1 }));

    // Two real workers, started together. Whichever loses serializes on the campaign row lock
    // and finds no slot; it must not also dispatch.
    await Promise.all([tick("worker-a"), tick("worker-b")]);

    const contacts = await contactsOf(campaign.id);
    expect(contacts.filter((c) => c.callId !== null)).toHaveLength(1);
    expect(await dispatchService.activeSlots(campaign.id)).toBe(1);
    expect((await campaignRow(campaign.id)).activeSlotCount).toBe(1);
  });

  it("keeps two campaigns' limits independent while sharing an organization", async () => {
    const a = await createCampaign(simple({ name: "A", customers: customers(4, 800), maxConcurrency: 1 }));
    const b = await createCampaign(simple({ name: "B", customers: customers(4, 900), maxConcurrency: 3 }));
    await tick();
    expect(await dispatchService.activeSlots(a.id)).toBe(1);
    expect(await dispatchService.activeSlots(b.id)).toBe(3);
  });

  it("holds a campaign slot from Call creation, not from Call dispatch", async () => {
    // The slot is what stops a campaign creating ten thousand queued Calls at once. A Call
    // sitting queued behind ORGANIZATION capacity is still occupying its campaign slot.
    const campaign = await createCampaign(simple({ customers: customers(3, 1000), maxConcurrency: 2 }));
    await tick();
    const contacts = await contactsOf(campaign.id);
    const queued = contacts.filter((c) => c.callId);
    expect(queued).toHaveLength(2);
    for (const contact of queued) {
      const [call] = await database.db.select().from(calls).where(eq(calls.id, contact.callId!));
      expect(call!.status).toBe("queued");
    }
    expect(await dispatchService.activeSlots(campaign.id)).toBe(2);
  });

  it("reclaims a slot whose holder died before the Call existed", async () => {
    const campaign = await createCampaign(simple({ customers: customers(2, 1100), maxConcurrency: 1 }));
    const contacts = await contactsOf(campaign.id);

    // A crashed worker: an unbound lease with an expiry already in the past.
    await database.db.transaction(async (tx) => {
      await tx.insert(campaignCapacityLeases).values({
        id: newId("campaignCapacityLease"),
        orgId,
        campaignId: campaign.id,
        contactId: contacts[0]!.id,
        workerId: "dead-worker",
        expiresAt: new Date(Date.now() - 60_000),
      });
      await tx.update(campaigns).set({ activeSlotCount: 1 }).where(eq(campaigns.id, campaign.id));
    });
    expect(await dispatchService.activeSlots(campaign.id)).toBe(1);

    await tick();

    // Reclaimed, and the contact -- which never left pending -- got dialed.
    const after = await contactsOf(campaign.id);
    expect(after.filter((c) => c.callId !== null)).toHaveLength(1);
    expect((await campaignRow(campaign.id)).activeSlotCount).toBe(1);
  });

  it("never reclaims a BOUND lease, however old", async () => {
    const campaign = await createCampaign(simple({ customers: customers(1, 1200), maxConcurrency: 1 }));
    await tick();
    // A bound lease has no expiry at all, so a two-hour call cannot have its slot taken by a
    // timer. The database's own CHECK makes that structural rather than a matter of the WHERE
    // clause being right.
    const [lease] = await database.db.select().from(campaignCapacityLeases)
      .where(eq(campaignCapacityLeases.campaignId, campaign.id));
    expect(lease!.callId).not.toBeNull();
    expect(lease!.expiresAt).toBeNull();

    const { recovered } = await capacity.recoverExpired();
    expect(recovered).toBe(0);
    expect(await dispatchService.activeSlots(campaign.id)).toBe(1);
  });

  it("clamps a campaign to the organization limit at create time", async () => {
    await database.db.update(organizationConcurrencyLimits)
      .set({ concurrencyLimit: 3 }).where(eq(organizationConcurrencyLimits.orgId, orgId));
    const response = await inject({
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: simple({ maxConcurrency: 4 }),
    });
    expect(response.statusCode).toBe(422);
    expect(json(response).error.code).toBe("CAMPAIGN_CONCURRENCY_ABOVE_ORGANIZATION_LIMIT");
    await database.db.update(organizationConcurrencyLimits)
      .set({ concurrencyLimit: 10 }).where(eq(organizationConcurrencyLimits.orgId, orgId));
  });
});

describe("pre-dial", () => {
  const withServer = (overrides: Json = {}) => simple({
    server: { url: "https://hooks.example.com/campaign" },
    predialPlan: { enabled: true },
    customers: customers(2, 2000),
    ...overrides,
  });

  it("dials when the server says eligible", async () => {
    predial.outcome = { decision: "eligible" };
    const campaign = await createCampaign(withServer());
    await tick();
    const contacts = await contactsOf(campaign.id);
    expect(contacts.every((c) => c.status === "contact.dispatched")).toBe(true);
    expect(predial.calls).toHaveLength(2);
  });

  it("skips with NO Call when the server says ineligible", async () => {
    predial.outcome = { decision: "ineligible" };
    const campaign = await createCampaign(withServer({ customers: customers(2, 2100) }));
    await tick();
    const contacts = await contactsOf(campaign.id);
    expect(contacts.every((c) => c.status === "contact.skipped")).toBe(true);
    // The whole point: a skipped contact never produced a Call, and the database forbids it
    // from carrying one.
    expect(contacts.every((c) => c.callId === null)).toBe(true);
    expect(contacts.every((c) => c.predialDecision === "ineligible")).toBe(true);
  });

  it("fails closed on every ambiguous answer, and places no Call", async () => {
    for (const [index, code] of ([
      "http_error", "malformed_body", "missing_eligible", "non_boolean_eligible",
      "invalid_content_type", "redirect", "body_too_large", "unsafe_destination",
    ] as const).entries()) {
      predial.outcome = { decision: "failed", code };
      const campaign = await createCampaign(withServer({
        name: `Predial ${code}`,
        customers: customers(1, 2200 + index * 10),
      }));
      await tick();
      const [contact] = await contactsOf(campaign.id);
      expect(contact!.status, code).toBe("contact.predial-failed");
      expect(contact!.callId, code).toBeNull();
      expect(contact!.predialFailureCode, code).toBe(code);
    }
  });

  it("retries a transport failure with the SAME attempt identity, then fails closed", async () => {
    predial.outcome = { decision: "failed", code: "timeout" };
    const campaign = await createCampaign(withServer({
      name: "Predial retry", customers: customers(1, 2400),
    }));

    await tick();
    let [contact] = await contactsOf(campaign.id);
    const attemptId = contact!.predialAttemptId;
    expect(attemptId).not.toBeNull();
    expect(contact!.status).toBe("contact.pending");

    await tick();
    await tick();

    [contact] = await contactsOf(campaign.id);
    // The budget is spent, and the contact fails closed rather than being asked forever.
    expect(contact!.status).toBe("contact.predial-failed");
    expect(contact!.callId).toBeNull();
    // Every attempt carried the ORIGINAL identity, so a server that honours it saw one
    // question rather than three.
    expect(contact!.predialAttemptId).toBe(attemptId);
    const sent = predial.calls.map((call) => call.headers["x-acalys-idempotency-key"]);
    expect(new Set(sent).size).toBe(1);
    expect(sent[0]).toBe(attemptId);
  });

  it("does not ask at all when the campaign never opted in", async () => {
    const campaign = await createCampaign(simple({ customers: customers(1, 2500) }));
    await tick();
    expect(predial.calls).toHaveLength(0);
    const [contact] = await contactsOf(campaign.id);
    expect(contact!.status).toBe("contact.dispatched");
  });

  it("keeps the plan but asks nobody when predialPlan is disabled", async () => {
    const campaign = await createCampaign(withServer({
      name: "Predial disabled", predialPlan: { enabled: false }, customers: customers(1, 2600),
    }));
    await tick();
    expect(predial.calls).toHaveLength(0);
    const [contact] = await contactsOf(campaign.id);
    expect(contact!.status).toBe("contact.dispatched");
  });

  it("sends campaign context and no Call, because no Call exists yet", async () => {
    predial.outcome = { decision: "eligible" };
    const campaign = await createCampaign(withServer({
      name: "Predial payload", customers: [{ number: "+14155552700", name: "Ada" }],
    }));
    await tick();

    const body = JSON.parse(predial.calls[0]!.body);
    expect(body.message.type).toBe("campaign.predial");
    expect(body.message.campaignId).toBe(campaign.id);
    expect(body.message.contact.number).toBe("+14155552700");
    expect(body.message.phoneNumber.id).toBe(phoneNumberId);
    // Deliberately absent. Fabricating a Call to fill the envelope would hand a customer a
    // Call id for a call that may never be placed.
    expect(body.message.call).toBeUndefined();
    expect(body.message.artifact).toBeUndefined();
    expect(predial.calls[0]!.headers["x-acalys-signature"]).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
  });

  it("releases the slot on every pre-dial outcome", async () => {
    predial.outcome = { decision: "ineligible" };
    const campaign = await createCampaign(withServer({
      name: "Predial slots", customers: customers(3, 2800), maxConcurrency: 1,
    }));
    await tick();
    await tick();
    await tick();
    const contacts = await contactsOf(campaign.id);
    expect(contacts.every((c) => c.status === "contact.skipped")).toBe(true);
    // No leaked slot: a campaign that skipped everything holds nothing.
    expect(await dispatchService.activeSlots(campaign.id)).toBe(0);
  });
});

describe("scheduling", () => {
  it("dials only inside its calling window, leaving contacts pending outside it (T7 slice 3b)", async () => {
    const now = new Date();
    const minute = (now.getUTCHours() * 60) + now.getUTCMinutes();
    // A window far from now, and one around now, both in UTC so the test needs no zone arithmetic.
    const closed = minute < 720 ? { start: 900, end: 1100 } : { start: 100, end: 300 };
    const open = { start: Math.max(0, minute - 30), end: Math.min(1440, minute + 30) };

    const waiting = await createCampaign(simple({
      name: "Window closed", customers: customers(2, 4100),
      callTimeWindow: { windows: [closed], timezone: "UTC" },
    }));
    expect(waiting.callTimeWindow).toEqual({ windows: [closed], timezone: "UTC" });
    await tick();
    await tick();
    const pending = await contactsOf(waiting.id);
    expect(pending.every((contact) => contact.status === "contact.pending" && contact.callId === null)).toBe(true);
    expect((await campaignRow(waiting.id)).status).toBe("in-progress");

    const dialling = await createCampaign(simple({
      name: "Window open", customers: customers(2, 4200),
      callTimeWindow: { windows: [open], timezone: "UTC", days: [now.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })] },
    }));
    await tick();
    expect((await contactsOf(dialling.id)).every((contact) => contact.callId !== null)).toBe(true);

    // Recurring, so a duplicate keeps it; fixed after creation, at the database.
    const copy = await createCampaign({ name: "Window copy", duplicateFromCampaignId: waiting.id });
    expect(copy.callTimeWindow).toEqual({ windows: [closed], timezone: "UTC" });
    await expect(database.db.update(campaigns).set({ callTimeWindow: null }).where(eq(campaigns.id, waiting.id)))
      .rejects.toThrow();

    for (const callTimeWindow of [
      { windows: [closed], timezone: "Mars/Olympus" },
      { windows: [{ start: 1200, end: 60 }], timezone: "UTC" },
      { windows: [closed] },
    ]) {
      const refused = await inject({
        method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
        payload: simple({ name: "Bad window", customers: customers(1, 4300), callTimeWindow }),
      });
      expect(refused.statusCode, refused.body).toBe(422);
    }
  });

  it("does not dispatch before earliestAt, and does at it", async () => {
    // A real near-future instant. `schedule_earliest_at` is immutable by trigger -- that is the
    // product requirement -- so the clock cannot be wound forward, and this waits for it.
    const earliestAt = new Date(Date.now() + 1_500);
    const campaign = await createCampaign(simple({
      name: "Scheduled", customers: customers(2, 3000),
      schedulePlan: { earliestAt: earliestAt.toISOString() },
    }));

    await tick();
    expect((await campaignRow(campaign.id)).status).toBe("scheduled");
    expect((await contactsOf(campaign.id)).every((c) => c.callId === null)).toBe(true);

    const started = await tickUntil(async () => (await campaignRow(campaign.id)).status === "in-progress");
    expect(started).toBe(true);

    const row = await campaignRow(campaign.id);
    expect(row.startedAt).not.toBeNull();
    // The activation instant comes from the DATABASE clock, and it is at or after the schedule.
    expect(row.startedAt!.getTime()).toBeGreaterThanOrEqual(earliestAt.getTime() - 1_000);
    // The deadline is derived once at activation and stored.
    expect(row.dispatchDeadlineAt!.getTime()).toBe(row.startedAt!.getTime() + 3_600_000);

    await tickUntil(async () => (await contactsOf(campaign.id)).every((c) => c.callId !== null));
    expect((await contactsOf(campaign.id)).every((c) => c.callId !== null)).toBe(true);
  }, 30_000);

  it("brings the deadline forward to latestAt when that is sooner", async () => {
    const earliestAt = new Date(Date.now() + 1_500);
    const latestAt = new Date(earliestAt.getTime() + 120_000);
    const campaign = await createCampaign(simple({
      name: "Bounded window", customers: customers(1, 3100),
      schedulePlan: { earliestAt: earliestAt.toISOString(), latestAt: latestAt.toISOString() },
    }));

    expect(await tickUntil(async () => (await campaignRow(campaign.id)).status === "in-progress")).toBe(true);

    const row = await campaignRow(campaign.id);
    // latestAt is far closer than the one-hour capacity horizon, so it wins.
    expect(row.dispatchDeadlineAt!.getTime()).toBe(latestAt.getTime());
  }, 30_000);

  it("never starts a campaign whose whole window already passed", async () => {
    // A zero-width window: latestAt equals earliestAt, which the contract allows. By the time
    // the campaign is due, its window has necessarily closed -- so this takes the
    // expired-before-start path deterministically rather than depending on the worker being
    // slower than some chosen gap.
    const instant = new Date(Date.now() + 1_200).toISOString();
    const campaign = await createCampaign(simple({
      name: "Window closed", customers: customers(2, 3150),
      schedulePlan: { earliestAt: instant, latestAt: instant },
    }));

    // It would start and immediately expire, emitting a start nobody could act on. It ends
    // instead, and its contacts terminalize so the counters still add up.
    expect(await tickUntil(async () => (await campaignRow(campaign.id)).status === "ended")).toBe(true);
    const contacts = await contactsOf(campaign.id);
    expect(contacts.every((c) => c.status === "contact.failed")).toBe(true);
    expect(contacts.every((c) => c.callId === null)).toBe(true);
    expect(contacts.every((c) => c.endedReason === "campaign.window-expired")).toBe(true);
  }, 30_000);

  it("stops dialing past the deadline and terminalizes what is left", async () => {
    const campaign = await createCampaign(simple({
      name: "Expiring", customers: customers(4, 3200), maxConcurrency: 1,
    }));
    await tick();
    expect((await contactsOf(campaign.id)).filter((c) => c.callId !== null)).toHaveLength(1);

    // The window closes.
    await database.db.update(campaigns)
      .set({ dispatchDeadlineAt: new Date(Date.now() - 1000) })
      .where(eq(campaigns.id, campaign.id));
    await tick();

    const contacts = await contactsOf(campaign.id);
    // The three that never got a Call are failed with a reason that says why; the one already
    // dispatched is untouched, because its Call is live.
    expect(contacts.filter((c) => c.status === "contact.failed")).toHaveLength(3);
    expect(contacts.filter((c) => c.status === "contact.failed")
      .every((c) => c.endedReason === "campaign.window-expired")).toBe(true);
    expect(contacts.filter((c) => c.status === "contact.dispatched")).toHaveLength(1);
  });
});

describe("Call result reconciliation", () => {
  it("completes a contact whose Call was actually placed", async () => {
    const campaign = await createCampaign(simple({ name: "Reconcile ok", customers: customers(1, 4000) }));
    await tick();
    const [contact] = await contactsOf(campaign.id);
    await endCall(contact!.callId!, "customer-ended-call");
    await tick();

    const [after] = await contactsOf(campaign.id);
    expect(after!.status).toBe("contact.completed");
    expect(after!.endedReason).toBe("customer-ended-call");
    expect(after!.terminalAt).not.toBeNull();
  });

  it("treats voicemail as a completed dialed call, and not as a pick-up", async () => {
    const campaign = await createCampaign(simple({ name: "Voicemail", customers: customers(1, 4100) }));
    await tick();
    const [contact] = await contactsOf(campaign.id);
    // What makes this a voicemail is the OBSERVATION, not the word in the ended reason. The
    // ended reason is prose the platform renames freely; a counter that read it would move a
    // customer's numbers on a rename, so the classification is recorded as its own evidence.
    await callService.recordAnswerDetection(orgId, contact!.callId!, {
      kind: "machine", source: "carrier-amd", confidence: 0.97, observedAt: new Date(),
    });
    await endCall(contact!.callId!, "voicemail");
    await tick();

    // A voicemail WAS a call that reached the network. It is completed here, and separately
    // does not count as `connected` in callMetrics.
    const [after] = await contactsOf(campaign.id);
    expect(after!.status).toBe("contact.completed");

    const summary = json(await inject({
      method: "GET", url: `/dashboard/v1/campaigns/${campaign.id}?includeCounters=true`, headers: { cookie },
    }));
    expect(summary.contactCounters.completed).toBe(1);
    expect(summary.callMetrics.dialed).toBe(1);
    expect(summary.callMetrics.connected).toBe(0);
    expect(summary.callMetrics.voicemail).toBe(1);
  });

  it("does not call a campaign a voicemail because its ended reason says so", async () => {
    // The regression this exists to prevent: an ended reason that merely READS like a machine
    // answer, with nothing having observed one. Counting it would be the old substring search
    // wearing a different name.
    const campaign = await createCampaign(simple({ name: "Prose", customers: customers(1, 4200) }));
    await tick();
    const [contact] = await contactsOf(campaign.id);
    await endCall(contact!.callId!, "voicemail");
    await tick();

    const summary = json(await inject({
      method: "GET", url: `/dashboard/v1/campaigns/${campaign.id}?includeCounters=true`, headers: { cookie },
    }));
    expect(summary.callMetrics.voicemail).toBe(0);
    expect(summary.callMetrics.connected).toBe(1);
  });

  it("fails a contact whose Call never reached the network", async () => {
    const campaign = await createCampaign(simple({ name: "Dead letter", customers: customers(1, 4200) }));
    await tick();
    const [contact] = await contactsOf(campaign.id);
    // Never handed to the transport and never answered -- the only campaign-side failure.
    await endCall(contact!.callId!, "dispatch-dead-lettered", { answered: false, reachedNetwork: false });
    await tick();

    const [after] = await contactsOf(campaign.id);
    expect(after!.status).toBe("contact.failed");
  });

  it("releases the slot exactly once, however many times it reconciles", async () => {
    const campaign = await createCampaign(simple({ name: "Release once", customers: customers(1, 4300) }));
    await tick();
    const [contact] = await contactsOf(campaign.id);
    await endCall(contact!.callId!, "customer-ended-call");

    await tick();
    await tick();
    await tick();

    expect(await dispatchService.activeSlots(campaign.id)).toBe(0);
    expect((await campaignRow(campaign.id)).activeSlotCount).toBe(0);
    const leases = await database.db.select().from(campaignCapacityLeases)
      .where(eq(campaignCapacityLeases.campaignId, campaign.id));
    expect(leases).toHaveLength(1);
    expect(leases[0]!.releaseReason).toBe("call_terminal");
  });

  it("decides the outcome from the Call's own history, not the ended reason's wording", () => {
    const at = new Date();

    // Reached the network. Rang out, went to a machine, was declined, was hung up after two
    // seconds -- all of it is a call the campaign successfully placed.
    expect(lifecycle.contactOutcomeFor({ reachedNetwork: true, startedAt: at })).toBe("contact.completed");
    expect(lifecycle.contactOutcomeFor({ reachedNetwork: true, startedAt: null })).toBe("contact.completed");
    // Answered: something picked up, so it plainly reached, whatever the history says.
    expect(lifecycle.contactOutcomeFor({ reachedNetwork: false, startedAt: at })).toBe("contact.completed");

    // Never rang and never answered: the only campaign-side failure.
    expect(lifecycle.contactOutcomeFor({ reachedNetwork: false, startedAt: null })).toBe("contact.failed");
  });

  it("does not fail a contact because its ended reason happens to say 'error'", async () => {
    // The regression this exists to prevent. The classification used to search the ended reason
    // for markers like `provider` and `error`, so a customer hang-up described with either word
    // was recorded as a call that never reached the network. Ended reasons are prose and get
    // renamed; outcomes must not move when they do.
    const campaign = await createCampaign(simple({ name: "Wording", customers: customers(1, 5500) }));
    await tick();
    const [contact] = await contactsOf(campaign.id);
    await endCall(contact!.callId!, "provider-error-customer-ended-call");
    await tick();

    const [after] = await contactsOf(campaign.id);
    expect(after!.status).toBe("contact.completed");
    expect(after!.endedReason).toBe("provider-error-customer-ended-call");
  });
});

describe("finalization", () => {
  it("ends a campaign only once every contact AND every slot is settled", async () => {
    const campaign = await createCampaign(simple({ name: "Finalize", customers: customers(2, 5000) }));
    await tick();
    const contacts = await contactsOf(campaign.id);

    await endCall(contacts[0]!.callId!, "customer-ended-call");
    await tick();
    // One call still live: not finished, however empty the pending queue looks.
    expect((await campaignRow(campaign.id)).status).toBe("in-progress");

    await endCall(contacts[1]!.callId!, "customer-ended-call");
    await tick();

    const row = await campaignRow(campaign.id);
    expect(row.status).toBe("ended");
    expect(row.endedReason).toBe("campaign.ended.success");
    expect(row.endedAt).not.toBeNull();
    expect(await lifecycle.outstandingContactCount(campaign.id)).toBe(0);
  });

  it("finishes a campaign whose contacts all terminalized without a Call", async () => {
    predial.outcome = { decision: "ineligible" };
    const campaign = await createCampaign(simple({
      name: "All skipped",
      server: { url: "https://hooks.example.com/campaign" },
      predialPlan: { enabled: true },
      customers: customers(2, 5100),
    }));
    await tick();
    expect((await campaignRow(campaign.id)).status).toBe("ended");
  });

  it("emits the lifecycle events in the same commit as the transitions", async () => {
    const campaign = await createCampaign(simple({ name: "Events", customers: customers(1, 5200) }));
    await tick();
    const [contact] = await contactsOf(campaign.id);
    await endCall(contact!.callId!, "customer-ended-call");
    await tick();

    const events = await database.db.select().from(outboxEvents)
      .where(eq(outboxEvents.orgId, orgId));
    const types = new Set(events.map((event) => event.eventType));
    expect(types.has("campaign.created")).toBe(true);
    expect(types.has("campaign.started")).toBe(true);
    expect(types.has("campaign.contact.dispatched")).toBe(true);
    expect(types.has("campaign.contact.completed")).toBe(true);
    expect(types.has("campaign.ended")).toBe(true);
  });
});

describe("cancellation linearizes with dispatch", () => {
  it("produces no Call for a contact when cancel wins", async () => {
    const campaign = await createCampaign(simple({ name: "Cancel first", customers: customers(3, 6000) }));
    await campaignService.cancel(orgId, campaign.id, {
      principal: { orgId, authType: "session", actorId: "user", role: "owner" } as never,
    });
    await tick();

    const contacts = await contactsOf(campaign.id);
    // Nothing crossed the boundary, so nothing can produce a Call afterwards.
    expect(contacts.every((c) => c.callId === null)).toBe(true);
    expect(contacts.every((c) => c.status === "contact.pending")).toBe(true);
    expect(await dispatchService.activeSlots(campaign.id)).toBe(0);
  });

  it("lets Calls already placed continue when cancel arrives after them", async () => {
    const campaign = await createCampaign(simple({ name: "Cancel after", customers: customers(2, 6100) }));
    await tick();
    const before = await contactsOf(campaign.id);
    expect(before.every((c) => c.callId !== null)).toBe(true);

    await campaignService.cancel(orgId, campaign.id, {
      principal: { orgId, authType: "session", actorId: "user", role: "owner" } as never,
    });

    // Cancelling is a statement about future dialing, not an instruction to hang up on people
    // who are mid-conversation.
    for (const contact of before) {
      const [call] = await database.db.select().from(calls).where(eq(calls.id, contact.callId!));
      expect(call!.status).toBe("queued");
    }
    expect((await campaignRow(campaign.id)).status).toBe("cancelled");
  });

  it("resolves a cancel racing a dispatch to exactly one of two valid outcomes", async () => {
    // Both orderings are legitimate; what must never happen is a third outcome -- a Call with
    // no contact link, or a contact claiming dispatched with no Call.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const campaign = await createCampaign(simple({
        name: `Race ${attempt}`, customers: customers(1, 6200 + attempt * 10),
      }));
      await Promise.all([
        tick(`race-worker-${attempt}`),
        campaignService.cancel(orgId, campaign.id, {
          principal: { orgId, authType: "session", actorId: "user", role: "owner" } as never,
        }),
      ]);

      const [contact] = await contactsOf(campaign.id);
      if (contact!.callId === null) {
        // Cancel won.
        expect(contact!.status).toBe("contact.pending");
      } else {
        // The Call commit won: exactly one Call, properly linked, and it is a real row.
        expect(contact!.status).toBe("contact.dispatched");
        const [call] = await database.db.select().from(calls).where(eq(calls.id, contact!.callId!));
        expect(call).toBeDefined();
      }
      expect((await campaignRow(campaign.id)).status).toBe("cancelled");
    }
  });
});

describe("campaign serverMessages", () => {
  it("encrypts selected pre-dial and server-message fields before authentication and delivery", async () => {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie },
      payload: {
        kind: "bearer", name: "Campaign encrypted payloads", token: "field-encryption-secret",
        encryptionEnabled: true,
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const credentialId = json(created).id;

    const predialCampaign = await createCampaign(simple({
      name: "Encrypted pre-dial",
      server: {
        url: "https://hooks.example.com/campaign", credentialId,
        encryptedPaths: ["$.message.customer.number", "$.message.contact.number"],
      },
      predialPlan: { enabled: true },
      customers: customers(1, 6870),
    }));
    await tick();
    expect(predial.calls).toHaveLength(1);
    const predialBody = JSON.parse(predial.calls[0]!.body);
    expect(JSON.stringify(predialBody)).not.toContain(customers(1, 6870)[0]!.number);
    expect(predialBody.message.customer.number.$acalysEncrypted).toMatchObject({
      version: 1, algorithm: "A256GCM", keyId: credentialId, keyVersion: 1,
    });
    expect(predialBody.message.contact.number.$acalysEncrypted).toMatchObject({
      version: 1, algorithm: "A256GCM", keyId: credentialId, keyVersion: 1,
    });
    expect((await contactsOf(predialCampaign.id))[0]!.status).toBe("contact.dispatched");

    predial.calls = [];
    webhook.calls = [];
    const messageCampaign = await createCampaign(simple({
      name: "Encrypted server message",
      server: {
        url: "https://hooks.example.com/campaign", credentialId,
        encryptedPaths: ["$.payload.campaignId"],
      },
      serverMessages: ["campaign.started"],
      customers: customers(1, 6880),
    }));
    await tick();
    const delivered = webhook.calls.find((call) => JSON.parse(call.body).type === "campaign.started");
    expect(delivered).toBeDefined();
    const messageBody = JSON.parse(delivered!.body);
    expect(messageBody.campaignId).toBe(messageCampaign.id);
    expect(messageBody.payload.campaignId).not.toBe(messageCampaign.id);
    expect(messageBody.payload.campaignId.$acalysEncrypted).toMatchObject({
      version: 1, algorithm: "A256GCM", keyId: credentialId, keyVersion: 1,
    });
  });

  it("refuses encrypted paths without an encryption-enabled server credential", async () => {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie },
      payload: {
        kind: "bearer", name: "Campaign plaintext credential", token: "plaintext-secret",
        encryptionEnabled: false,
      },
    });
    const response = await inject({
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: simple({
        name: "Invalid encryption",
        server: {
          url: "https://hooks.example.com/campaign", credentialId: json(created).id,
          encryptedPaths: ["$.message.customer.number"],
        },
      }),
    });
    expect(response.statusCode, response.body).toBe(422);
    expect(response.body).toContain("request encryption enabled");
  });

  it("applies the rotated server credential to both pre-dial and server messages", async () => {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie },
      payload: { kind: "bearer", name: "Campaign bearer", token: "bearer-secret", encryptionEnabled: false },
    });
    expect(created.statusCode, created.body).toBe(201);
    const credentialId = json(created).id;

    const campaign = await createCampaign(simple({
      name: "Authenticated callbacks",
      server: { url: "https://hooks.example.com/campaign", credentialId },
      predialPlan: { enabled: true },
      serverMessages: ["campaign.started", "contact.dispatched"],
      customers: customers(1, 6900),
    }));
    const rotated = await inject({
      method: "POST", url: `/dashboard/v1/credentials/${credentialId}/rotate`, headers: { cookie },
      payload: { secret: "rotated-bearer-secret" },
    });
    expect(rotated.statusCode, rotated.body).toBe(200);
    await tick();

    expect(predial.calls).toHaveLength(1);
    expect(predial.calls[0]!.headers.authorization).toBe("Bearer rotated-bearer-secret");
    expect(webhook.calls.length).toBeGreaterThanOrEqual(1);
    expect(webhook.calls.every((call) => call.headers.authorization === "Bearer rotated-bearer-secret")).toBe(true);
    expect(JSON.stringify(await campaignRow(campaign.id))).not.toContain("bearer-secret");
  });

  it("enforces credential revocation before either outbound request is sent", async () => {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie },
      payload: { kind: "bearer", name: "Revoked campaign bearer", token: "revoked-secret", encryptionEnabled: false },
    });
    const credentialId = json(created).id;
    const campaign = await createCampaign(simple({
      name: "Revoked callbacks",
      server: { url: "https://hooks.example.com/campaign", credentialId },
      predialPlan: { enabled: true },
      serverMessages: ["campaign.started"],
      customers: customers(1, 6925),
    }));
    const removed = await inject({
      method: "DELETE", url: `/dashboard/v1/credentials/${credentialId}`, headers: { cookie },
    });
    expect(removed.statusCode, removed.body).toBe(204);
    await tick();

    expect(predial.calls).toHaveLength(0);
    expect(webhook.calls).toHaveLength(0);
    expect((await contactsOf(campaign.id))[0]!.status).toBe("contact.predial-failed");
    const [message] = await database.db.select().from(campaignServerMessages)
      .where(and(eq(campaignServerMessages.campaignId, campaign.id), eq(campaignServerMessages.messageType, "campaign.started")));
    expect(message!.state).toBe("dead_letter");
    expect(message!.lastErrorCode).toBe("credential_unavailable");
  });

  it("acquires and applies OAuth tokens without storing them on the Campaign", async () => {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie },
      payload: {
        kind: "oauth2", name: "Campaign OAuth", tokenUrl: "https://auth.example.com/token",
        clientId: "campaign-client", clientSecret: "oauth-secret", scope: "campaign.write",
        encryptionEnabled: false,
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const credentialId = json(created).id;
    const campaign = await createCampaign(simple({
      name: "OAuth callback",
      server: { url: "https://hooks.example.com/campaign", credentialId },
      serverMessages: ["campaign.started"],
      customers: customers(1, 6950),
    }));
    await tick();

    expect(oauth.calls).toEqual([{
      tokenUrl: "https://auth.example.com/token",
      clientId: "campaign-client",
      clientSecret: "oauth-secret",
      scope: "campaign.write",
      timeoutMs: 10_000,
    }]);
    expect(webhook.calls[0]!.headers.authorization).toBe("Bearer campaign-access-token");
    expect(JSON.stringify(await campaignRow(campaign.id))).not.toContain("campaign-access-token");
  });

  it("queues only the selected types and suppresses the rest", async () => {
    const campaign = await createCampaign(simple({
      name: "Selective",
      server: { url: "https://hooks.example.com/campaign" },
      serverMessages: ["contact.dispatched"],
      customers: customers(1, 7000),
    }));
    await tick();

    const messages = await database.db.select().from(campaignServerMessages)
      .where(eq(campaignServerMessages.campaignId, campaign.id));
    const dispatched = messages.find((m) => m.messageType === "contact.dispatched");
    const started = messages.find((m) => m.messageType === "campaign.started");
    // Its exact state depends on whether the (unreachable) test destination answered; what
    // matters is that it was queued for delivery rather than suppressed.
    expect(dispatched!.state).not.toBe("suppressed");
    // Recorded rather than dropped, so "why did I not receive campaign.started" is answerable.
    expect(started!.state).toBe("suppressed");
  });

  it("honours zero retries and persists the HTTP failure evidence", async () => {
    webhook.outcome = {
      outcome: "failed", retryable: true, reason: "status", statusCode: 503, reasonCode: "http_status",
    };
    const campaign = await createCampaign(simple({
      name: "No retries",
      server: {
        url: "https://hooks.example.com/campaign",
        backoffPlan: { type: "fixed", maxRetries: 0, baseDelaySeconds: 2 },
      },
      serverMessages: ["campaign.started"],
      customers: customers(1, 6970),
    }));
    await tick();
    const [message] = await database.db.select().from(campaignServerMessages)
      .where(and(eq(campaignServerMessages.campaignId, campaign.id), eq(campaignServerMessages.messageType, "campaign.started")));
    expect(message).toMatchObject({ state: "dead_letter", attempts: 1, maxAttempts: 1, lastStatusCode: 503 });
    const [attempt] = await database.db.select().from(campaignServerMessageDeliveries)
      .where(eq(campaignServerMessageDeliveries.messageId, message!.id));
    expect(attempt).toMatchObject({ attempt: 1, outcome: "refused", statusCode: 503, reasonCode: "http_status" });
  });

  it("uses fixed delay and keeps one stable message id through the configured retry", async () => {
    webhook.outcome = {
      outcome: "failed", retryable: false, reason: "status", statusCode: 429, reasonCode: "http_status",
    };
    const campaign = await createCampaign(simple({
      name: "One fixed retry",
      server: {
        url: "https://hooks.example.com/campaign",
        backoffPlan: { type: "fixed", maxRetries: 1, baseDelaySeconds: 3 },
      },
      serverMessages: ["campaign.started"],
      customers: customers(1, 6975),
    }));
    await tick();
    let [message] = await database.db.select().from(campaignServerMessages)
      .where(and(eq(campaignServerMessages.campaignId, campaign.id), eq(campaignServerMessages.messageType, "campaign.started")));
    const stableId = message!.id;
    expect(message).toMatchObject({ state: "failed", attempts: 1, maxAttempts: 2, lastStatusCode: 429 });
    expect(message!.nextAttemptAt.getTime() - message!.updatedAt.getTime()).toBe(3_000);

    await database.db.update(campaignServerMessages).set({ nextAttemptAt: new Date(0) })
      .where(eq(campaignServerMessages.id, stableId));
    webhook.outcome = { outcome: "delivered", statusCode: 204 };
    await tick();
    [message] = await database.db.select().from(campaignServerMessages)
      .where(eq(campaignServerMessages.id, stableId));
    expect(message).toMatchObject({ id: stableId, state: "delivered", attempts: 2, maxAttempts: 2 });
    const attempts = await database.db.select().from(campaignServerMessageDeliveries)
      .where(eq(campaignServerMessageDeliveries.messageId, stableId));
    expect(attempts.map((row) => row.attempt).sort()).toEqual([1, 2]);
  });

  it("never retries a configured excluded status", async () => {
    webhook.outcome = {
      outcome: "failed", retryable: true, reason: "status", statusCode: 400, reasonCode: "http_status",
    };
    const campaign = await createCampaign(simple({
      name: "Excluded status",
      server: {
        url: "https://hooks.example.com/campaign",
        backoffPlan: { maxRetries: 5, baseDelaySeconds: 1, excludedStatusCodes: [400, 401, 403, 404] },
      },
      serverMessages: ["campaign.started"],
      customers: customers(1, 6980),
    }));
    await tick();
    const [message] = await database.db.select().from(campaignServerMessages)
      .where(and(eq(campaignServerMessages.campaignId, campaign.id), eq(campaignServerMessages.messageType, "campaign.started")));
    expect(message).toMatchObject({ state: "dead_letter", attempts: 1, maxAttempts: 6, lastStatusCode: 400, lastErrorCode: "http_status_excluded" });
  });

  it("suppresses everything for a campaign with no destination", async () => {
    const campaign = await createCampaign(simple({ name: "No server", customers: customers(1, 7100) }));
    await tick();
    const messages = await database.db.select().from(campaignServerMessages)
      .where(eq(campaignServerMessages.campaignId, campaign.id));
    expect(messages.every((m) => m.state === "suppressed")).toBe(true);
  });
});

describe("multi-worker safety", () => {
  it("dispatches each contact exactly once with four workers racing", async () => {
    const campaign = await createCampaign(simple({
      name: "Four workers", customers: customers(8, 8000), maxConcurrency: 8,
    }));

    await Promise.all([tick("w1"), tick("w2"), tick("w3"), tick("w4")]);

    const contacts = await contactsOf(campaign.id);
    const dispatched = contacts.filter((c) => c.callId !== null);
    expect(dispatched).toHaveLength(8);
    // Eight contacts, eight distinct Calls, no duplicates.
    expect(new Set(dispatched.map((c) => c.callId)).size).toBe(8);
    expect(await dispatchService.activeSlots(campaign.id)).toBe(8);
    expect((await campaignRow(campaign.id)).activeSlotCount).toBe(8);

    const [held] = await database.db.select({ total: sql<number>`count(*)::int` })
      .from(campaignCapacityLeases)
      .where(and(
        eq(campaignCapacityLeases.campaignId, campaign.id),
        sql`${campaignCapacityLeases.releasedAt} IS NULL`,
      ));
    expect(held!.total).toBe(8);
  });
});

/**
 * `sortBy=duration` and `sortBy=cost` order campaigns by facts that live on their Calls.
 *
 * Both were previously accepted and then quietly ordered by createdAt, so these campaigns are
 * created in an order that matches neither rollup: a fallback to creation order is visibly
 * wrong rather than accidentally right.
 *
 * The Calls are real ones, dispatched by the worker and ended through the Call domain's own
 * transition. Only `cost_micros` and the start instant are adjusted afterwards, because a
 * deterministic test cannot otherwise make one call cost more or last longer than another.
 */
describe("list sorting by call rollups", () => {
  /** campaign name -> its id, so assertions read in names rather than ids. */
  const created = new Map<string, string>();

  /**
   * Dispatch a campaign's contacts, end each Call, and give the campaign the stated totals.
   *
   * The duration is applied by moving `started_at` back from `ended_at`: `duration_ms` is a
   * generated column (migration 0013), so it can only be expressed through the timestamps.
   */
  async function runCampaign(name: string, totalDurationMs: number, totalCostMicros: number) {
    const campaign = await createCampaign(simple({ name, customers: customers(2) }));
    created.set(name, campaign.id);
    await tick();
    const contacts = await contactsOf(campaign.id);
    const dialed = contacts.filter((contact) => contact.callId !== null);
    expect(dialed.length).toBeGreaterThan(0);

    const perCallDurationMs = Math.round(totalDurationMs / dialed.length);
    const perCallCostMicros = Math.round(totalCostMicros / dialed.length);
    for (const contact of dialed) {
      // As `endCall`, but leaving `started_at` unset: the Call domain allows it to be written
      // exactly once, while the Call is active or ended, and never changed after. Ending first
      // and then writing the answer instant relative to `ended_at` is the only order that both
      // respects that rule and produces a chosen duration.
      await database.db.transaction(async (tx) => {
        await tx.update(callDispatchJobs).set({ state: "cancelled" })
          .where(eq(callDispatchJobs.callId, contact.callId!));
        await callService.transitionTx(tx, orgId, contact.callId!, "ended", {
          actorType: "system",
          reason: "test.call_terminal",
          endedReason: "customer-ended-call",
        });
      });
      const [ended] = await database.db.select().from(calls).where(eq(calls.id, contact.callId!));
      await database.db.update(calls).set({
        startedAt: new Date(ended!.endedAt!.getTime() - perCallDurationMs),
        costMicros: perCallCostMicros,
      }).where(eq(calls.id, contact.callId!));
    }
    return campaign.id;
  }

  async function names(sortBy: string, sortOrder: string): Promise<string[]> {
    const listed = await inject({
      method: "GET",
      url: `/dashboard/v1/campaigns?limit=100&sortBy=${sortBy}&sortOrder=${sortOrder}`,
      headers: { cookie },
    });
    expect(listed.statusCode).toBe(200);
    return json(listed).results
      .map((row: Json) => row.name)
      .filter((name: string) => created.has(name));
  }

  beforeAll(async () => {
    // cheap-long: a long conversation that cost almost nothing.
    await runCampaign("cheap-long", 90_000, 2_000);
    // dear-short: over in seconds, and expensive.
    await runCampaign("dear-short", 2_000, 900_000);
    // silent: created, never dialed, so both rollups are zero rather than NULL.
    const quiet = await createCampaign(simple({ name: "silent", customers: customers(1) }));
    created.set("silent", quiet.id);
  }, 120_000);

  it("orders by summed call duration in both directions", async () => {
    expect(await names("duration", "DESC")).toEqual(["cheap-long", "dear-short", "silent"]);
    expect(await names("duration", "ASC")).toEqual(["silent", "dear-short", "cheap-long"]);
  });

  it("orders by summed call cost, which is a different order from duration", async () => {
    expect(await names("cost", "DESC")).toEqual(["dear-short", "cheap-long", "silent"]);
    expect(await names("cost", "ASC")).toEqual(["silent", "cheap-long", "dear-short"]);
  });

  it("keeps a campaign that dialed nothing in the list rather than dropping it", async () => {
    for (const sortBy of ["duration", "cost"]) {
      expect(await names(sortBy, "DESC")).toContain("silent");
      expect(await names(sortBy, "ASC")).toContain("silent");
    }
  });

  it("paginates a rollup sort without repeating or skipping a campaign", async () => {
    const listed = await inject({
      method: "GET",
      url: "/dashboard/v1/campaigns?limit=100&sortBy=cost&sortOrder=DESC",
      headers: { cookie },
    });
    const everything = json(listed).results.map((row: Json) => row.name);

    const paged: string[] = [];
    for (let page = 1; page <= everything.length; page += 1) {
      const one = await inject({
        method: "GET",
        url: `/dashboard/v1/campaigns?limit=1&page=${page}&sortBy=cost&sortOrder=DESC`,
        headers: { cookie },
      });
      paged.push(...json(one).results.map((row: Json) => row.name));
    }
    expect(paged).toEqual(everything);
  });
});

/**
 * Who answered decides what a campaign counts as a pick-up.
 *
 * The classification is OBSERVED evidence on the Call (migration 0083), never re-derived from
 * the ended reason. These prove the counters read that evidence, that the first observation is
 * the one that stands, and that a deployment with no detector still reports honest numbers
 * rather than zero pick-ups.
 */
describe("human and machine answers", () => {
  async function dialedCampaign(name: string) {
    const campaign = await createCampaign(simple({ name, customers: customers(3) }));
    await tick();
    const dialed = (await contactsOf(campaign.id)).filter((contact) => contact.callId);
    expect(dialed.length).toBe(3);
    for (const contact of dialed) await endCall(contact.callId!, "customer-ended-call");
    return { campaignId: campaign.id, callIds: dialed.map((contact) => contact.callId!) };
  }

  async function metrics(campaignId: string) {
    const response = await inject({
      method: "GET",
      url: `/dashboard/v1/campaigns/${campaignId}?includeCounters=true`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    return json(response).callMetrics as { dialed: number; connected: number; voicemail: number };
  }

  it("counts a machine answer as voicemail and never as a pick-up", async () => {
    const { campaignId, callIds } = await dialedCampaign("amd-machine");
    await callService.recordAnswerDetection(orgId, callIds[0]!, {
      kind: "machine", source: "carrier-amd", confidence: 0.92, observedAt: new Date(),
    });

    expect(await metrics(campaignId)).toEqual({ dialed: 3, connected: 2, voicemail: 1 });
  });

  it("counts an answered call with no detection as connected, not as voicemail", async () => {
    // The honest reading of "nobody looked": the call was answered, and nothing observed a
    // machine. A deployment without AMD must not report zero pick-ups on every campaign.
    const { campaignId } = await dialedCampaign("amd-absent");
    expect(await metrics(campaignId)).toEqual({ dialed: 3, connected: 3, voicemail: 0 });
  });

  it("counts an explicit human observation as a pick-up", async () => {
    const { campaignId, callIds } = await dialedCampaign("amd-human");
    await callService.recordAnswerDetection(orgId, callIds[0]!, {
      kind: "human", source: "carrier-amd", observedAt: new Date(),
    });
    expect(await metrics(campaignId)).toEqual({ dialed: 3, connected: 3, voicemail: 0 });
  });

  it("treats 'detection ran and could not tell' as connected rather than as a machine", async () => {
    const { campaignId, callIds } = await dialedCampaign("amd-unknown");
    await callService.recordAnswerDetection(orgId, callIds[0]!, {
      kind: "unknown", source: "runtime-detector", observedAt: new Date(),
    });
    expect(await metrics(campaignId)).toEqual({ dialed: 3, connected: 3, voicemail: 0 });
  });

  it("keeps the first observation when a callback is replayed or contradicted", async () => {
    const { campaignId, callIds } = await dialedCampaign("amd-replay");
    const callId = callIds[0]!;
    const observedAt = new Date();

    const first = await callService.recordAnswerDetection(orgId, callId, {
      kind: "machine", source: "carrier-amd", observedAt,
    });
    expect(first).toEqual({ recorded: true, kind: "machine" });

    // A replay of the same message is normal traffic, not an error.
    const replay = await callService.recordAnswerDetection(orgId, callId, {
      kind: "machine", source: "carrier-amd", observedAt,
    });
    expect(replay).toEqual({ recorded: false, kind: "machine" });

    // A later message that disagrees is a fact about the message, not about the call.
    const contradiction = await callService.recordAnswerDetection(orgId, callId, {
      kind: "human", source: "sip-signal", observedAt: new Date(Date.now() + 5_000),
    });
    expect(contradiction).toEqual({ recorded: false, kind: "machine" });

    // Arrival order did not decide what happened.
    expect(await metrics(campaignId)).toEqual({ dialed: 3, connected: 2, voicemail: 1 });
  });

  it("refuses to rewrite a classification even from direct SQL", async () => {
    const { callIds } = await dialedCampaign("amd-immutable");
    const callId = callIds[0]!;
    await callService.recordAnswerDetection(orgId, callId, {
      kind: "machine", source: "carrier-amd", observedAt: new Date(),
    });

    // The service is not the only thing that can hold a connection to this table.
    await expect(database.db.update(calls).set({ answerKind: "human" })
      .where(eq(calls.id, callId))).rejects.toThrow();
    const [unchanged] = await database.db.select().from(calls).where(eq(calls.id, callId));
    expect(unchanged!.answerKind).toBe("machine");
  });

  it("refuses a classification without provenance", async () => {
    const { callIds } = await dialedCampaign("amd-shape");
    await expect(database.db.update(calls).set({ answerKind: "machine" })
      .where(eq(calls.id, callIds[0]!))).rejects.toThrow();
  });
});

/**
 * No campaign starves behind another, however big the one in front of it is.
 *
 * The worker bounds how many campaigns it serves per tick, which is right -- unbounded fan-out
 * across campaigns is how one tick starves everything else. What matters is that the bound
 * limits how MANY are served, not WHICH ones ever are.
 */
describe("scheduler fairness", () => {
  it("rotates through more runnable campaigns than one tick can serve", async () => {
    // Four runnable campaigns and a bound of two: the ordering is what decides whether the last
    // two ever run at all. Created oldest-first, so a stable started_at ordering would return
    // the same first two on every tick.
    const ids: string[] = [];
    for (const name of ["first", "second", "third", "fourth"]) {
      const campaign = await createCampaign(simple({ name: `fair-${name}`, customers: customers(4) }));
      ids.push(campaign.id);
    }

    const servedPerTick: string[][] = [];
    for (let tick = 0; tick < 4; tick += 1) {
      servedPerTick.push(await lifecycle.runnableCampaignIds(2));
    }

    // Two per tick, never more: the bound still holds.
    for (const served of servedPerTick) expect(served.length).toBe(2);

    // And across four ticks every campaign was served, which a stable ordering could not do.
    const everyoneServed = new Set(servedPerTick.flat());
    for (const id of ids) expect(everyoneServed.has(id), id).toBe(true);
  });

  it("gives a newly started campaign a turn without waiting for a full cycle", async () => {
    const established = await createCampaign(simple({ name: "fair-established", customers: customers(4) }));
    await lifecycle.runnableCampaignIds(50);

    // It has been served; a campaign created now has never been.
    const fresh = await createCampaign(simple({ name: "fair-fresh", customers: customers(4) }));
    const served = await lifecycle.runnableCampaignIds(1);

    expect(served).toEqual([fresh.id]);
    expect(served).not.toContain(established.id);
  });

  it("does not let a campaign that makes no progress hold the front of the queue", async () => {
    // A campaign is stamped when it is TAKEN, not when it succeeds. A campaign that dispatches
    // nothing therefore still yields its turn -- which is what stops one poisoned campaign, or
    // one with a very slow pre-dial server, from blocking every campaign behind it.
    const stuck = await createCampaign(simple({ name: "fair-stuck", customers: customers(4) }));
    const other = await createCampaign(simple({ name: "fair-other", customers: customers(4) }));

    const firstTick = await lifecycle.runnableCampaignIds(1);
    expect(firstTick).toEqual([stuck.id]);
    // Nothing was dispatched for it between the ticks; it is still runnable and still first by
    // start order. Only the rotation key moved.
    const secondTick = await lifecycle.runnableCampaignIds(1);
    expect(secondTick).toEqual([other.id]);
  });
});

/*
 * Stopping a worker. It used to clear its timer and close the pool underneath whatever tick was
 * running -- crash-safe, because every claim is a lease, but not graceful: the tick went on
 * claiming contacts for later campaigns against a closing pool, and every deploy looked like a
 * crash in the logs.
 */
describe("graceful shutdown", () => {
  /** Its own consumer, built from the app's real services, so stopping it stops only this. */
  const isolatedWorker = () => new CampaignWorkerConsumer(
    capacity, lifecycle, dispatchService, app.get(CampaignServerMessagePublisher),
  );

  /** A pre-dial answer this test hands out when it chooses to. */
  function gatedPredial() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = predial.ask;
    predial.calls = [];
    predial.ask = async function (input) {
      this.calls.push(input);
      await gate;
      return { decision: "eligible" };
    };
    return { release, restore: () => { predial.ask = original; } };
  }

  const leasesOf = (campaignId: string) => database.db.select().from(campaignCapacityLeases)
    .where(eq(campaignCapacityLeases.campaignId, campaignId));

  it("finishes the contact in hand, hands back the ones it had not started, and claims nothing new", async () => {
    const campaign = await createCampaign(simple({
      name: "Drain", maxConcurrency: 3, customers: customers(3, 9100),
      server: { url: "https://hooks.example.com/drain" }, predialPlan: { enabled: true },
    }));
    const gated = gatedPredial();
    const drainer = isolatedWorker();
    try {
      drainer.start("drain-worker");
      // The first contact is now blocked on its pre-dial answer; the other two are claimed
      // in the same batch and waiting their turn.
      await waitUntil(async () => predial.calls.some((call) => call.body.includes(campaign.id)));

      const stopping = drainer.stop(10_000);
      // It waits for the tick rather than returning at once -- that is the whole difference.
      expect(await Promise.race([stopping.then(() => "stopped"), sleep(200).then(() => "waiting")])).toBe("waiting");

      gated.release();
      await expect(stopping).resolves.toEqual({ drained: true });
    } finally {
      gated.restore();
    }

    const contacts = await contactsOf(campaign.id);
    // The contact in hand finished: its pre-dial server was asked, so its answer counts.
    expect(contacts[0]).toMatchObject({ status: "contact.dispatched" });
    expect(contacts[0]!.callId).not.toBeNull();
    // Nothing new was started once stopping began.
    expect(predial.calls.filter((call) => call.body.includes(campaign.id))).toHaveLength(1);
    // The two it had claimed and not started are back, and their slots are free NOW.
    expect(contacts.slice(1).map((contact) => [contact.status, contact.callId])).toEqual([
      ["contact.pending", null], ["contact.pending", null],
    ]);
    const returned = (await leasesOf(campaign.id)).filter((lease) => lease.releaseReason === "worker_shutdown");
    expect(returned).toHaveLength(2);
    const row = await campaignRow(campaign.id);
    expect(row.activeSlotCount).toBe(await capacity.observedSlotCount(campaign.id));

    // And another worker takes them at once -- no lease to wait out.
    predial.outcome = { decision: "eligible" };
    await tick("successor-worker");
    const after = await contactsOf(campaign.id);
    expect(after.every((contact) => contact.status === "contact.dispatched")).toBe(true);
    expect(new Set(after.map((contact) => contact.callId)).size).toBe(3);
  });

  it("does not wait past its grace for a tick that will not finish", async () => {
    const campaign = await createCampaign(simple({
      name: "Stuck drain", customers: customers(1, 9200),
      server: { url: "https://hooks.example.com/stuck" }, predialPlan: { enabled: true },
    }));
    const gated = gatedPredial();
    const drainer = isolatedWorker();
    try {
      drainer.start("stuck-worker");
      await waitUntil(async () => predial.calls.some((call) => call.body.includes(campaign.id)));
      const started = Date.now();
      await expect(drainer.stop(100)).resolves.toEqual({ drained: false });
      expect(Date.now() - started).toBeLessThan(2_000);
      // Readiness drops the moment stopping begins, whatever the tick is doing.
      expect(drainer.healthSnapshot().stopped).toBe(true);
    } finally {
      gated.release();
      gated.restore();
    }
    // The abandoned tick still converges: the contact completes, nothing is left half-done.
    await waitUntil(async () => (await contactsOf(campaign.id))[0]!.status === "contact.dispatched");
    const row = await campaignRow(campaign.id);
    expect(row.activeSlotCount).toBe(await capacity.observedSlotCount(campaign.id));
  });
});

function sleep(ms: number) {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(25);
  }
  throw new Error("condition not reached");
}
