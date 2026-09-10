import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { calls, campaignContacts, campaigns, phoneNumbers } from "../../src/common/db/schema.js";
import { newId } from "../../src/common/security/ids.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { CampaignWorkerConsumer } from "../../src/modules/campaigns/campaign-worker.consumer.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * The progression an operator actually watches.
 *
 * Not "does the API return a status" but: does the dashboard's own polling see the campaign move
 * through its states in the right order, one contact at a time, with each contact's OWN ended
 * reason appearing as its call finishes and not before?
 *
 * Every assertion below reads through the same dashboard endpoints the browser polls
 * (`GET /campaigns/:id?includeCounters=true` and `GET /campaigns/:id/contacts`), because the
 * question is what the operator sees, not what the database holds. Concurrency is pinned to 1
 * so the sequence is deterministic: exactly one call is live at any moment, which is also the
 * shape that makes "the second one's reason appears when the second one ends" checkable at all.
 */

type Json = Record<string, any>;
const json = <T = Json>(response: { body: string }): T => JSON.parse(response.body) as T;

let app: NestFastifyApplication;
let database: Database;
let callService: CallService;
let worker: CampaignWorkerConsumer;
let cookie: string;
let orgId: string;
let assistantId: string;
let phoneNumberId: string;

function inject(options: any) {
  return app.getHttpAdapter().getInstance().inject(options);
}

const tick = () => worker.runOnce("live-progression-worker");

/** What the dashboard's campaign poll returns. */
async function pollCampaign(campaignId: string) {
  const response = await inject({
    method: "GET",
    url: `/dashboard/v1/campaigns/${campaignId}?includeCounters=true`,
    headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
  return json(response);
}

/** What the dashboard's contact-table poll returns, in dial order. */
async function pollContacts(campaignId: string) {
  const response = await inject({
    method: "GET",
    url: `/dashboard/v1/campaigns/${campaignId}/contacts?limit=50`,
    headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
  return json(response).results as Array<{
    id: string; number: string; name?: string; status: string;
    callId?: string; endedReason?: string; dispatchedAt?: string;
  }>;
}

/** Move a Call along its real lifecycle, through the Call domain's own state machine. */
async function advanceCall(callId: string, to: "ringing" | "in-progress", reason: string) {
  await database.db.transaction(async (tx) => {
    await callService.transitionTx(tx, orgId, callId, to, { actorType: "system", reason });
  });
}

/**
 * End a Call for a stated reason, optionally having been answered first.
 *
 * "Answered" is expressed by transitioning through `in-progress`, not by writing `started_at`:
 * the Call domain sets that column itself on that transition and then refuses to let it change,
 * which is exactly right — a test that wrote it by hand would be asserting against a state the
 * platform cannot produce. A call nobody picked up therefore ends straight from `ringing`.
 */
/**
 * End a Call the way a real one ends.
 *
 * `answered` and `reachedNetwork` are separate because the contact outcome distinguishes them:
 * a call that rang and was not picked up DID reach the network and completes, while one that
 * was dead-lettered before it ever rang did not and fails. The outcome reads the Call's own
 * transition history, so a Call that reached the network has to actually ring here rather than
 * jumping from queued straight to ended.
 */
async function endCall(callId: string, endedReason: string, answered = true, reachedNetwork = true) {
  const [current] = await database.db.select({ status: calls.status }).from(calls)
    .where(eq(calls.id, callId)).limit(1);

  if (reachedNetwork && current!.status === "queued") {
    await advanceCall(callId, "ringing", "test.ringing");
  }

  if (answered && current!.status !== "in-progress") {
    await advanceCall(callId, "in-progress", "test.answered");
  }
  await database.db.transaction(async (tx) => {
    await callService.transitionTx(tx, orgId, callId, "ended", {
      actorType: "system", reason: "test.terminal", endedReason,
    });
  });
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  database = app.get(Database);
  callService = app.get(CallService);
  worker = app.get(CampaignWorkerConsumer);

  const signup = await inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email: "live@example.com", password: "correct-horse-battery-staple", organizationName: "Live" },
  });
  cookie = sessionCookie(signup.headers["set-cookie"]);
  orgId = json(signup).organization.id;

  const created = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Live assistant" },
  });
  assistantId = json(created).id;
  const published = await inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);

  phoneNumberId = newId("phoneNumber");
  await database.db.insert(phoneNumbers).values({
    id: phoneNumberId, orgId, provider: "twilio", number: "+14155551000", name: "Live number",
  });
}, 120_000);

afterAll(async () => {
  await app?.close();
});

describe("the progression an operator watches, one poll at a time", () => {
  it("walks three contacts through dial, answer and terminate, each with its own reason", async () => {
    const create = await inject({
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: {
        name: "Live progression",
        assistantId,
        phoneNumberId,
        maxConcurrency: 1,
        customers: [
          { number: "+14155550101", name: "First" },
          { number: "+14155550102", name: "Second" },
          { number: "+14155550103", name: "Third" },
        ],
      },
    });
    expect(create.statusCode, create.body).toBe(201);
    const campaignId = json(create).id as string;

    /* --- poll 0: launched, nothing dialed ------------------------------ */

    let campaign = await pollCampaign(campaignId);
    let contacts = await pollContacts(campaignId);
    expect(campaign.status).toBe("in-progress");
    expect(campaign.contactCounters).toEqual({
      pending: 3, dispatched: 0, completed: 0, failed: 0, skipped: 0, predialFailed: 0,
    });
    expect(campaign.callMetrics).toEqual({ dialed: 0, connected: 0, voicemail: 0 });
    // Every contact is pending, and none of them is pretending to have a call or a reason.
    expect(contacts.map((contact) => contact.status)).toEqual([
      "contact.pending", "contact.pending", "contact.pending",
    ]);
    expect(contacts.every((contact) => contact.callId === undefined)).toBe(true);
    expect(contacts.every((contact) => contact.endedReason === undefined)).toBe(true);

    /* --- poll 1: the first contact is dialing -------------------------- */

    await tick();
    campaign = await pollCampaign(campaignId);
    contacts = await pollContacts(campaignId);

    expect(campaign.contactCounters.dispatched).toBe(1);
    expect(campaign.contactCounters.pending).toBe(2);
    expect(contacts[0]!.status).toBe("contact.dispatched");
    expect(contacts[0]!.callId).toMatch(/^call_/);
    expect(contacts[0]!.dispatchedAt).toBeTruthy();
    // Concurrency is 1, so the other two have NOT been dialed. This is the check that would
    // catch a campaign that eagerly created a Call for every contact at launch.
    expect(contacts[1]!.status).toBe("contact.pending");
    expect(contacts[2]!.status).toBe("contact.pending");
    expect(contacts[1]!.callId).toBeUndefined();

    // No reason yet: the call has not ended, and inventing one here would be a lie the operator
    // would read as an outcome.
    expect(contacts[0]!.endedReason).toBeUndefined();

    const firstCallId = contacts[0]!.callId!;

    /* --- the first call rings, then connects --------------------------- */

    await advanceCall(firstCallId, "ringing", "test.ringing");
    contacts = await pollContacts(campaignId);
    // Still dispatched, still no reason. The contact tracks "we placed a call", and the Call
    // itself owns where that call has got to.
    expect(contacts[0]!.status).toBe("contact.dispatched");
    expect(contacts[0]!.endedReason).toBeUndefined();

    await advanceCall(firstCallId, "in-progress", "test.answered");
    campaign = await pollCampaign(campaignId);
    contacts = await pollContacts(campaignId);
    expect(contacts[0]!.status).toBe("contact.dispatched");
    // A live call is dialed but has not yet resolved into an outcome.
    expect(campaign.callMetrics.dialed).toBe(1);
    expect(campaign.contactCounters.completed).toBe(0);

    /* --- poll 2: the first call ends, its reason appears --------------- */

    await endCall(firstCallId, "customer-ended-call");
    await tick();

    campaign = await pollCampaign(campaignId);
    contacts = await pollContacts(campaignId);

    expect(contacts[0]!.status).toBe("contact.completed");
    // THE reason, on THAT contact, and only now.
    expect(contacts[0]!.endedReason).toBe("customer-ended-call");
    expect(campaign.contactCounters.completed).toBe(1);
    expect(campaign.callMetrics).toEqual({ dialed: 2, connected: 1, voicemail: 0 });

    // The freed slot went to exactly one more contact, in dial order.
    expect(contacts[1]!.status).toBe("contact.dispatched");
    expect(contacts[1]!.callId).toMatch(/^call_/);
    expect(contacts[1]!.callId).not.toBe(firstCallId);
    expect(contacts[2]!.status).toBe("contact.pending");

    // And the first contact's reason did not bleed onto the second.
    expect(contacts[1]!.endedReason).toBeUndefined();

    const secondCallId = contacts[1]!.callId!;

    /* --- poll 3: the second call ends with a DIFFERENT reason ---------- */

    await advanceCall(secondCallId, "ringing", "test.ringing");
    // A machine answered, and that is recorded as an OBSERVATION rather than left to be read
    // back out of the ended reason. The two numbers below are separate because the evidence is.
    await callService.recordAnswerDetection(orgId, secondCallId, {
      kind: "machine", source: "carrier-amd", confidence: 0.95, observedAt: new Date(),
    });
    await endCall(secondCallId, "voicemail");
    await tick();

    campaign = await pollCampaign(campaignId);
    contacts = await pollContacts(campaignId);

    // Voicemail is a call that reached the network, so the contact COMPLETED...
    expect(contacts[1]!.status).toBe("contact.completed");
    // ...carrying its own reason, not the first contact's.
    expect(contacts[1]!.endedReason).toBe("voicemail");
    expect(contacts[0]!.endedReason).toBe("customer-ended-call");
    expect(campaign.contactCounters.completed).toBe(2);
    // ...and it is NOT counted as a human pick-up, which is the whole reason the two numbers
    // are separate.
    expect(campaign.callMetrics.connected).toBe(1);
    expect(campaign.callMetrics.voicemail).toBe(1);

    expect(contacts[2]!.status).toBe("contact.dispatched");
    const thirdCallId = contacts[2]!.callId!;

    /* --- poll 4: the third fails, and the campaign finishes ------------ */

    // A call that never reached the network, so this contact FAILS rather than completing.
    await endCall(thirdCallId, "dispatch-dead-lettered", false, false);
    await tick();

    campaign = await pollCampaign(campaignId);
    contacts = await pollContacts(campaignId);

    expect(contacts[2]!.status).toBe("contact.failed");
    expect(contacts[2]!.endedReason).toBe("dispatch-dead-lettered");
    expect(campaign.contactCounters).toEqual({
      pending: 0, dispatched: 0, completed: 2, failed: 1, skipped: 0, predialFailed: 0,
    });

    // Every contact terminal and every slot released, so the campaign is finished -- and it
    // says so with the success reason, because "ended" means it ran to completion.
    expect(campaign.status).toBe("ended");
    expect(campaign.endedReason).toBe("campaign.ended.success");

    // Each contact kept its own reason to the end. This is the assertion that would fail if
    // reconciliation ever wrote one contact's outcome onto another.
    expect(contacts.map((contact) => [contact.name, contact.status, contact.endedReason])).toEqual([
      ["First", "contact.completed", "customer-ended-call"],
      ["Second", "contact.completed", "voicemail"],
      ["Third", "contact.failed", "dispatch-dead-lettered"],
    ]);
  }, 120_000);

  it("keeps counters and reasons consistent when two calls end between one poll and the next", async () => {
    // The operator does not poll between every event. Two calls finishing inside one interval
    // must both be reflected, each with its own reason, rather than the later one overwriting
    // the earlier.
    const create = await inject({
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: {
        name: "Batched poll",
        assistantId,
        phoneNumberId,
        maxConcurrency: 2,
        customers: [
          { number: "+14155550201", name: "A" },
          { number: "+14155550202", name: "B" },
        ],
      },
    });
    expect(create.statusCode, create.body).toBe(201);
    const campaignId = json(create).id as string;

    await tick();
    let contacts = await pollContacts(campaignId);
    expect(contacts.every((contact) => contact.status === "contact.dispatched")).toBe(true);

    // Both end, for different reasons, with no poll in between.
    await endCall(contacts[0]!.callId!, "customer-ended-call");
    await endCall(contacts[1]!.callId!, "customer-did-not-answer", false);
    await tick();

    const campaign = await pollCampaign(campaignId);
    contacts = await pollContacts(campaignId);

    expect(contacts.map((contact) => [contact.name, contact.status, contact.endedReason])).toEqual([
      ["A", "contact.completed", "customer-ended-call"],
      ["B", "contact.completed", "customer-did-not-answer"],
    ]);
    expect(campaign.contactCounters.completed).toBe(2);
    // A no-answer was dialed but nobody picked up: counted as dialed, not as connected.
    expect(campaign.callMetrics.dialed).toBe(2);
    expect(campaign.callMetrics.connected).toBe(1);
    expect(campaign.status).toBe("ended");
  }, 120_000);

  it("shows a cancelled campaign's already-live call finishing, and the undialed ones stopping", async () => {
    const create = await inject({
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: {
        name: "Cancel mid-flight",
        assistantId,
        phoneNumberId,
        maxConcurrency: 1,
        customers: [
          { number: "+14155550301", name: "Live one" },
          { number: "+14155550302", name: "Never dialed" },
        ],
      },
    });
    const campaignId = json(create).id as string;

    await tick();
    let contacts = await pollContacts(campaignId);
    const liveCallId = contacts[0]!.callId!;
    await advanceCall(liveCallId, "ringing", "test.ringing");
    await advanceCall(liveCallId, "in-progress", "test.answered");

    await inject({
      method: "POST", url: `/dashboard/v1/campaigns/${campaignId}/cancel`, headers: { cookie },
    });

    let campaign = await pollCampaign(campaignId);
    contacts = await pollContacts(campaignId);
    expect(campaign.status).toBe("cancelled");
    expect(campaign.endedReason).toBe("campaign.in-progress.ended-by-user");
    // The live call is untouched -- cancelling is about future dialing, not hanging up on
    // somebody mid-conversation.
    expect(contacts[0]!.status).toBe("contact.dispatched");
    const [liveCall] = await database.db.select().from(calls).where(eq(calls.id, liveCallId));
    expect(liveCall!.status).toBe("in-progress");

    // And no tick will ever dial the second one.
    await tick();
    await tick();
    contacts = await pollContacts(campaignId);
    expect(contacts[1]!.status).toBe("contact.pending");
    expect(contacts[1]!.callId).toBeUndefined();

    // When the live call does end, its contact still reconciles and reports its reason.
    await endCall(liveCallId, "customer-ended-call");
    await tick();
    contacts = await pollContacts(campaignId);
    expect(contacts[0]!.status).toBe("contact.completed");
    expect(contacts[0]!.endedReason).toBe("customer-ended-call");

    // The campaign stays cancelled: it did not run to completion, and saying "ended" would
    // claim it had.
    campaign = await pollCampaign(campaignId);
    expect(campaign.status).toBe("cancelled");
  }, 120_000);
});

describe("what the contact table can join from the Call", () => {
  it("exposes the Call id the dashboard opens the existing Call view with", async () => {
    const create = await inject({
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: {
        name: "Call linkage", assistantId, phoneNumberId, maxConcurrency: 1,
        customers: [{ number: "+14155550401", name: "Linked" }],
      },
    });
    const campaignId = json(create).id as string;
    await tick();

    const contacts = await pollContacts(campaignId);
    const callId = contacts[0]!.callId!;

    // The Call is a real, ordinary Call that the existing Call surface can serve -- which is
    // why the campaign detail table links to it rather than rebuilding transcript or recording
    // views of its own.
    const call = await inject({
      method: "GET", url: `/dashboard/v1/calls/${callId}`, headers: { cookie },
    });
    expect(call.statusCode).toBe(200);
    expect(json(call).id).toBe(callId);
    expect(json(call).type).toBe("outboundPhoneCall");

    // Duration and cost live on the Call, not copied onto the contact.
    const [row] = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, campaignId));
    expect(Object.keys(row!)).not.toContain("cost");
    expect(Object.keys(row!)).not.toContain("durationSeconds");
  }, 120_000);
});
