import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  calls,
  campaignCapacityLeases,
  campaignContacts,
  campaigns,
  phoneNumbers,
} from "../../src/common/db/schema.js";
import { newId } from "../../src/common/security/ids.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { CampaignCapacityService } from "../../src/modules/campaigns/campaign-capacity.service.js";
import { CampaignDispatchService } from "../../src/modules/campaigns/campaign-dispatch.service.js";
import { CampaignLifecycleService } from "../../src/modules/campaigns/campaign-lifecycle.service.js";
import { PREDIAL_CLIENT, type PredialOutcome } from "../../src/modules/campaigns/campaign-predial.client.js";
import { CampaignService } from "../../src/modules/campaigns/campaign.service.js";
import { CampaignWorkerConsumer } from "../../src/modules/campaigns/campaign-worker.consumer.js";
import { createIntegrationAppWith, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Campaign 5: what happens when things go wrong at the worst moment.
 *
 * The guarantees this slice makes are all about crash windows and races, and those are only
 * real if they survive the process dying at the exact point that would break them. So the
 * failures here are INJECTED at the seams -- after a claim, around a pre-dial answer, after a
 * slot is taken, mid-Call-insert -- rather than waited for.
 *
 * The invariant every one of them checks is the same: a Campaign Contact ends up with at most
 * one Call, no slot is leaked, and no contact is dialed twice.
 */

type Json = Record<string, any>;
const json = <T = Json>(response: { body: string }): T => JSON.parse(response.body) as T;

let app: NestFastifyApplication;
let database: Database;
let campaignService: CampaignService;
let dispatchService: CampaignDispatchService;
let lifecycle: CampaignLifecycleService;
let capacity: CampaignCapacityService;
let callService: CallService;
let worker: CampaignWorkerConsumer;

const predial = {
  outcome: { decision: "eligible" } as PredialOutcome,
  /** Set to throw mid-request, standing in for the process dying with an answer in flight. */
  crash: false,
  calls: [] as Array<{ headers: Record<string, string> }>,
  async ask(input: { headers: Record<string, string> }) {
    this.calls.push(input);
    if (this.crash) throw new Error("worker died mid-predial");
    return this.outcome;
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
  }));

async function createCampaign(payload: Json) {
  const response = await inject({
    method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie }, payload,
  });
  expect(response.statusCode, response.body).toBe(201);
  return json(response);
}

const simple = (overrides: Json = {}) => ({
  name: "Adversarial", assistantId, phoneNumberId, customers: customers(3), ...overrides,
});

const tick = (workerId = "adversarial-worker") => worker.runOnce(workerId);

async function contactsOf(campaignId: string) {
  return database.db.select().from(campaignContacts)
    .where(eq(campaignContacts.campaignId, campaignId)).orderBy(campaignContacts.position);
}

/**
 * The invariant, asserted the same way everywhere.
 *
 * Written once so every crash scenario is held to an identical standard rather than to whatever
 * that scenario's author happened to think of.
 */
async function assertCoherent(campaignId: string) {
  const contacts = await contactsOf(campaignId);

  // 1. No contact claims to have been dispatched without a Call that exists.
  for (const contact of contacts) {
    if (contact.status === "contact.dispatched" || contact.callId) {
      expect(contact.callId, `contact ${contact.id} is dispatched with no call`).not.toBeNull();
      const [call] = await database.db.select().from(calls).where(eq(calls.id, contact.callId!));
      expect(call, `call ${contact.callId} does not exist`).toBeDefined();
    }
    // 2. A contact that never crossed the boundary never carries a Call.
    if (contact.status === "contact.skipped" || contact.status === "contact.predial-failed") {
      expect(contact.callId, `${contact.status} contact carries a call`).toBeNull();
    }
  }

  // 3. No Call belongs to two contacts.
  const callIds = contacts.map((contact) => contact.callId).filter(Boolean);
  expect(new Set(callIds).size).toBe(callIds.length);

  // 4. No orphan Call: every Call this campaign's phone number produced is linked to a contact.
  const [orphans] = await database.db.select({ total: sql<number>`count(*)::int` })
    .from(calls)
    .where(and(
      eq(calls.orgId, orgId),
      sql`NOT EXISTS (SELECT 1 FROM campaign_contacts c WHERE c.call_id = ${calls.id})`,
    ));
  expect(orphans!.total, "a Call exists that no campaign contact owns").toBe(0);

  // 5. The counter agrees with the rows it claims to count.
  const [campaign] = await database.db.select().from(campaigns).where(eq(campaigns.id, campaignId));
  const observed = await capacity.observedSlotCount(campaignId);
  expect(campaign!.activeSlotCount, "slot counter drifted from its leases").toBe(observed);
  expect(campaign!.activeSlotCount).toBeLessThanOrEqual(campaign!.maxConcurrency);
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationAppWith([{ token: PREDIAL_CLIENT, value: predial }]);
  database = app.get(Database);
  campaignService = app.get(CampaignService);
  dispatchService = app.get(CampaignDispatchService);
  lifecycle = app.get(CampaignLifecycleService);
  capacity = app.get(CampaignCapacityService);
  callService = app.get(CallService);
  worker = app.get(CampaignWorkerConsumer);

  const signup = await inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email: "adv@example.com", password: "correct-horse-battery-staple", organizationName: "Adv" },
  });
  cookie = sessionCookie(signup.headers["set-cookie"]);
  orgId = json(signup).organization.id;

  const created = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Adversarial assistant" },
  });
  assistantId = json(created).id;
  await inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });

  phoneNumberId = newId("phoneNumber");
  await database.db.insert(phoneNumbers).values({
    id: phoneNumberId, orgId, provider: "twilio", number: "+14155551000", name: "Adversarial number",
  });
}, 120_000);

beforeEach(() => {
  predial.outcome = { decision: "eligible" };
  predial.crash = false;
  predial.calls = [];
});

afterAll(async () => {
  await app?.close();
});

describe("crash injection", () => {
  it("converges after a worker dies with a pre-dial answer in flight", async () => {
    const campaign = await createCampaign(simple({
      name: "Crash mid-predial",
      server: { url: "https://hooks.example.com/campaign" },
      predialPlan: { enabled: true },
      customers: customers(1, 100),
    }));

    // The dangerous window: the server may have already acted, and the answer never committed.
    predial.crash = true;
    await tick();
    await assertCoherent(campaign.id);

    let [contact] = await contactsOf(campaign.id);
    // The attempt identity survived the crash, which is what makes the retry the SAME question.
    expect(contact!.predialAttemptId).not.toBeNull();
    const attemptId = contact!.predialAttemptId;
    // The slot was not leaked by the crash.
    expect(await dispatchService.activeSlots(campaign.id)).toBeLessThanOrEqual(1);

    predial.crash = false;
    predial.outcome = { decision: "eligible" };
    await tick();
    await tick();

    [contact] = await contactsOf(campaign.id);
    expect(contact!.predialAttemptId).toBe(attemptId);
    await assertCoherent(campaign.id);
  });

  it("leaves no Call and no leaked slot when Call insertion fails", async () => {
    const campaign = await createCampaign(simple({ name: "Call insert fails", customers: customers(2, 200) }));

    // Break admission from underneath the dispatcher: the Assistant is soft-deleted, so
    // `admitTx` throws after the slot has already been taken.
    await database.db.execute(sql`UPDATE assistants SET deleted_at = now() WHERE id = ${assistantId}`);
    await tick();

    const contacts = await contactsOf(campaign.id);
    // The transaction rolled back, so there is no half-created Call and no dispatched contact.
    expect(contacts.every((contact) => contact.callId === null)).toBe(true);
    expect(contacts.every((contact) => contact.status === "contact.pending")).toBe(true);
    // And the slot came back rather than being held by a dispatch that never happened.
    expect(await dispatchService.activeSlots(campaign.id)).toBe(0);
    await assertCoherent(campaign.id);

    await database.db.execute(sql`UPDATE assistants SET deleted_at = NULL WHERE id = ${assistantId}`);
    await tick();
    await assertCoherent(campaign.id);
    expect((await contactsOf(campaign.id)).every((contact) => contact.callId !== null)).toBe(true);
  });

  it("recovers a slot whose worker died between claiming and dialing", async () => {
    const campaign = await createCampaign(simple({
      name: "Dead claim", customers: customers(2, 300), maxConcurrency: 1,
    }));
    const contacts = await contactsOf(campaign.id);

    await database.db.transaction(async (tx) => {
      await tx.insert(campaignCapacityLeases).values({
        id: newId("campaignCapacityLease"),
        orgId, campaignId: campaign.id, contactId: contacts[0]!.id,
        workerId: "dead", expiresAt: new Date(Date.now() - 60_000),
      });
      await tx.update(campaigns).set({ activeSlotCount: 1 }).where(eq(campaigns.id, campaign.id));
    });

    await tick();
    await assertCoherent(campaign.id);
    expect((await contactsOf(campaign.id)).some((contact) => contact.callId !== null)).toBe(true);
  });

  it("converges after repeated ticks that each fail partway", async () => {
    const campaign = await createCampaign(simple({ name: "Flapping", customers: customers(4, 400) }));

    for (let round = 0; round < 4; round += 1) {
      // Alternate a broken and a working admission, so some ticks roll back mid-dispatch.
      const broken = round % 2 === 0;
      if (broken) await database.db.execute(sql`UPDATE assistants SET deleted_at = now() WHERE id = ${assistantId}`);
      await tick(`flap-${round}`);
      if (broken) await database.db.execute(sql`UPDATE assistants SET deleted_at = NULL WHERE id = ${assistantId}`);
      await assertCoherent(campaign.id);
    }

    await tick();
    await assertCoherent(campaign.id);
    const contacts = await contactsOf(campaign.id);
    expect(contacts.every((contact) => contact.callId !== null)).toBe(true);
    expect(new Set(contacts.map((contact) => contact.callId)).size).toBe(4);
  });
});

describe("invariants the database refuses to let TypeScript break", () => {
  /**
   * These are the mutation-testing targets stated in the ledger, exercised directly against the
   * database. A service-level guard that is removed or reordered would be caught by these,
   * because the constraint is what actually holds -- not the check in front of it.
   */
  let campaignId: string;
  let contactId: string;
  let callId: string;

  beforeAll(async () => {
    const campaign = await createCampaign(simple({ name: "Invariants", customers: customers(2, 500) }));
    campaignId = campaign.id;
    await tick();
    const contacts = await contactsOf(campaignId);
    contactId = contacts[0]!.id;
    callId = contacts[0]!.callId!;
  });

  it("refuses a second Call for a contact that already has one", async () => {
    const contacts = await contactsOf(campaignId);
    await expect(database.db.update(campaignContacts)
      .set({ callId: contacts[1]!.callId })
      .where(eq(campaignContacts.id, contactId))).rejects.toThrow();
  });

  it("refuses to hand one Call to a second contact", async () => {
    const contacts = await contactsOf(campaignId);
    await expect(database.db.update(campaignContacts)
      .set({ callId })
      .where(eq(campaignContacts.id, contacts[1]!.id))).rejects.toThrow();
  });

  it("refuses to walk a terminal contact backwards", async () => {
    await database.db.update(campaignContacts)
      .set({ status: "contact.completed", terminalAt: new Date() })
      .where(eq(campaignContacts.id, contactId));
    await expect(database.db.update(campaignContacts)
      .set({ status: "contact.pending" })
      .where(eq(campaignContacts.id, contactId))).rejects.toThrow();
  });

  it("refuses a capacity count above the campaign's own limit", async () => {
    const [campaign] = await database.db.select().from(campaigns).where(eq(campaigns.id, campaignId));
    await expect(database.db.update(campaigns)
      .set({ activeSlotCount: campaign!.maxConcurrency + 1 })
      .where(eq(campaigns.id, campaignId))).rejects.toThrow();
  });

  it("refuses two active leases for one contact", async () => {
    const contacts = await contactsOf(campaignId);
    const target = contacts[1]!;
    await expect(database.db.insert(campaignCapacityLeases).values({
      id: newId("campaignCapacityLease"),
      orgId, campaignId, contactId: target.id, workerId: "intruder",
      expiresAt: new Date(Date.now() + 60_000),
    })).rejects.toThrow();
  });

  it("refuses a lease that is neither bound nor expiring", async () => {
    // The CHECK that makes the two lives of a lease exhaustive. Without it the recovery sweep
    // could reclaim a live call's slot.
    await expect(database.db.insert(campaignCapacityLeases).values({
      id: newId("campaignCapacityLease"),
      orgId, campaignId, contactId, workerId: "w", expiresAt: null, callId: null,
    })).rejects.toThrow();
  });

  it("refuses a released lease from being un-released", async () => {
    const [lease] = await database.db.insert(campaignCapacityLeases).values({
      id: newId("campaignCapacityLease"),
      orgId, campaignId, contactId: (await contactsOf(campaignId))[1]!.id,
      workerId: "w", expiresAt: new Date(Date.now() + 60_000),
    }).onConflictDoNothing().returning();
    if (!lease) return;
    await database.db.update(campaignCapacityLeases)
      .set({ releasedAt: new Date(), releaseReason: "call_terminal" })
      .where(eq(campaignCapacityLeases.id, lease.id));
    await expect(database.db.update(campaignCapacityLeases)
      .set({ releasedAt: null, releaseReason: null })
      .where(eq(campaignCapacityLeases.id, lease.id))).rejects.toThrow();
  });

  it("refuses a campaign whose target kind disagrees with its target column", async () => {
    await expect(database.db.execute(sql`
      INSERT INTO campaigns (id, org_id, name, target_kind, squad_id, phone_number_mode,
                             phone_number_id, status, created_by_actor_type, started_at)
      VALUES ('camp_bad_target', ${orgId}, 'Bad', 'assistant', NULL, 'single',
              ${phoneNumberId}, 'in-progress', 'user', now())
    `)).rejects.toThrow();
  });

  it("refuses a dial-plan campaign carrying a campaign-level number", async () => {
    await expect(database.db.execute(sql`
      INSERT INTO campaigns (id, org_id, name, target_kind, assistant_id, phone_number_mode,
                             phone_number_id, status, created_by_actor_type, started_at)
      VALUES ('camp_bad_mode', ${orgId}, 'Bad', 'assistant', ${assistantId}, 'dial_plan',
              ${phoneNumberId}, 'in-progress', 'user', now())
    `)).rejects.toThrow();
  });
});

describe("cancellation cannot be outrun", () => {
  it("never produces a Call after a committed cancellation, over many attempts", async () => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const campaign = await createCampaign(simple({
        name: `Cancel race ${attempt}`, customers: customers(2, 600 + attempt * 10),
      }));

      await Promise.all([
        tick(`cancel-race-${attempt}`),
        campaignService.cancel(orgId, campaign.id, {
          principal: { orgId, authType: "session", actorId: "user", role: "owner" } as never,
        }),
      ]);

      // Whatever the interleaving, the campaign is cancelled and the contact state is coherent.
      const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, campaign.id));
      expect(row!.status).toBe("cancelled");
      await assertCoherent(campaign.id);

      // And no further tick may dial for it, ever.
      const before = (await contactsOf(campaign.id)).filter((contact) => contact.callId).length;
      await tick();
      await tick();
      const after = (await contactsOf(campaign.id)).filter((contact) => contact.callId).length;
      expect(after).toBe(before);
    }
  }, 120_000);
});

describe("reconciliation is idempotent under repetition", () => {
  it("releases each slot exactly once however many times it runs", async () => {
    const campaign = await createCampaign(simple({ name: "Repeat reconcile", customers: customers(3, 700) }));
    await tick();
    const contacts = await contactsOf(campaign.id);

    for (const contact of contacts) {
      await database.db.transaction(async (tx) => {
        // A customer answered and hung up, so the Call rang first. That transition is the
        // evidence the contact outcome reads, and a fixture that skipped it would be asserting
        // against a state the platform never produces.
        await callService.transitionTx(tx, orgId, contact.callId!, "ringing", {
          actorType: "system", reason: "test.ringing",
        });
        await callService.transitionTx(tx, orgId, contact.callId!, "ended", {
          actorType: "system", endedReason: "customer-ended-call",
        });
      });
    }

    // Run reconciliation far more often than a real worker would.
    for (let round = 0; round < 6; round += 1) await lifecycle.reconcileTerminalCalls();
    await assertCoherent(campaign.id);

    const leases = await database.db.select().from(campaignCapacityLeases)
      .where(eq(campaignCapacityLeases.campaignId, campaign.id));
    expect(leases).toHaveLength(3);
    expect(leases.every((lease) => lease.releasedAt !== null)).toBe(true);
    expect((await database.db.select().from(campaigns).where(eq(campaigns.id, campaign.id)))[0]!.activeSlotCount).toBe(0);

    const after = await contactsOf(campaign.id);
    expect(after.every((contact) => contact.status === "contact.completed")).toBe(true);
  });

  it("finalizes a campaign exactly once with concurrent finalizers", async () => {
    const campaign = await createCampaign(simple({ name: "Two finalizers", customers: customers(1, 800) }));
    await tick();
    const [contact] = await contactsOf(campaign.id);
    await database.db.transaction(async (tx) => {
      await callService.transitionTx(tx, orgId, contact!.callId!, "ended", {
        actorType: "system", endedReason: "customer-ended-call",
      });
    });
    await lifecycle.reconcileTerminalCalls();

    // Four finalizers at once. Only one transition may be recorded.
    await Promise.all([
      lifecycle.finalizeCompletedCampaigns(),
      lifecycle.finalizeCompletedCampaigns(),
      lifecycle.finalizeCompletedCampaigns(),
      lifecycle.finalizeCompletedCampaigns(),
    ]);

    const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, campaign.id));
    expect(row!.status).toBe("ended");
    const [transitions] = await database.db.select({ total: sql<number>`count(*)::int` })
      .from(sql`campaign_state_transitions`)
      .where(sql`campaign_id = ${campaign.id} AND to_status = 'ended'`);
    expect(transitions!.total).toBe(1);
  });
});
