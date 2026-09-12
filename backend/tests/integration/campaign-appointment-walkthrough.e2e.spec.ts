import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { asc, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { calls, campaignContacts, phoneNumbers } from "../../src/common/db/schema.js";
import { newId } from "../../src/common/security/ids.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { parseCampaignCsv } from "../../src/modules/campaigns/campaign-csv.js";
import { buildCallInputOverrides } from "../../src/modules/campaigns/campaign-variables.js";
import { CampaignWorkerConsumer } from "../../src/modules/campaigns/campaign-worker.consumer.js";
import { RuntimeVariableBag, readVariableValues } from "../../src/modules/runtime/runtime-variable-bag.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * The reference platform's own "personalized appointment campaign" walkthrough, run against
 * Acalys end to end.
 *
 * Worth having as its own suite because it is the scenario the product is FOR, and because it
 * crosses every seam at once: a CSV whose extra columns become per-contact variables, a
 * campaign that dials from them, an ordinary Call carrying that one contact's values, and a
 * voicemail outcome that must not be counted as a human pick-up.
 *
 * The assertion that matters most is the boring-sounding one: Ada's call says Ada's date and
 * Sam's says Sam's. Getting that wrong produces no error anywhere -- the calls still go out,
 * they just tell people the wrong appointment.
 *
 * Source: docs.vapi.ai/outbound-campaigns/build-personalized-appointment-campaign
 */

type Json = Record<string, any>;
const json = <T = Json>(response: { body: string }): T => JSON.parse(response.body) as T;

/** The guide's CSV, character for character. */
const GUIDE_CSV = [
  "number,name,appointment_date,location",
  "+14155550100,Ada,August 21 at 10:00 AM,Market Street",
  "+14155550101,Sam,August 22 at 2:30 PM,Mission Street",
].join("\n") + "\n";

/** The guide's voicemail template, using the same three variables as the live prompt. */
const VOICEMAIL_TEMPLATE =
  "Hi {{name}}, this is a reminder about your appointment on {{appointment_date}} at {{location}}. "
  + "Please contact us if you need to reschedule.";

let app: NestFastifyApplication;
let database: Database;
let callService: CallService;
let worker: CampaignWorkerConsumer;
let cookie: string;
let orgId: string;
let assistantId: string;
let phoneNumberId: string;

const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);

/** Render a template the way the runtime does, from a bag built exactly as a Call builds one. */
function renderForContact(
  template: string,
  overrides: Record<string, unknown>,
  authoritative: { callId: string; number: string },
): string {
  const bag = new RuntimeVariableBag();
  bag.merge({
    call: { id: authoritative.callId },
    customer: { number: authoritative.number },
  }, { source: "SYSTEM", trust: "server", allowProtected: true, operationId: "call-built-ins" });
  bag.merge(readVariableValues(overrides), {
    source: "CALL_INPUT", trust: "operator", operationId: "call-input",
  });
  const values = bag.snapshot() as Record<string, unknown>;
  return template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_match, key: string) =>
    key in values ? String(values[key]) : "");
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  database = app.get(Database);
  callService = app.get(CallService);
  worker = app.get(CampaignWorkerConsumer);

  const signup = await inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email: "clinic@example.com", password: "correct-horse-battery-staple", organizationName: "Clinic" },
  });
  cookie = sessionCookie(signup.headers["set-cookie"]);
  orgId = json(signup).organization.id;

  // The guide's Assistant: waits for the caller, and greets them by name with their own
  // appointment details.
  const created = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie },
    payload: { name: "Appointment reminder" },
  });
  assistantId = json(created).id;
  const published = await inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);

  phoneNumberId = newId("phoneNumber");
  await database.db.insert(phoneNumbers).values({
    id: phoneNumberId, orgId, provider: "twilio", number: "+14155559000", name: "Clinic line",
  });
}, 120_000);

afterAll(async () => { await app?.close(); });

describe("the personalized appointment campaign, end to end", () => {
  it("turns the guide's CSV into a campaign whose calls each carry their own details", async () => {
    /* --- 1. the CSV ------------------------------------------------- */

    // Parsed by the SERVER parser, which is the authoritative one. `number` and `name` are
    // understood columns; `appointment_date` and `location` become variables by virtue of
    // being there at all.
    const parsed = parseCampaignCsv(GUIDE_CSV);
    expect(parsed.errors).toEqual([]);
    expect(parsed.headers).toEqual(["number", "name", "appointment_date", "location"]);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toEqual({
      rowNumber: 1,
      number: "+14155550100",
      name: "Ada",
      variableValues: { appointment_date: "August 21 at 10:00 AM", location: "Market Street" },
    });
    expect(parsed.rows[1]!.variableValues).toEqual({
      appointment_date: "August 22 at 2:30 PM", location: "Mission Street",
    });

    /* --- 2. the campaign -------------------------------------------- */

    const create = await inject({
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: {
        name: "August appointment reminders",
        assistantId,
        phoneNumberId,
        // The guide's advice: start low while testing.
        maxConcurrency: 2,
        customers: parsed.rows.map((row) => ({
          number: row.number,
          ...(row.name ? { name: row.name } : {}),
          assistantOverrides: { variableValues: row.variableValues },
        })),
      },
    });
    expect(create.statusCode, create.body).toBe(201);
    const campaignId = json(create).id as string;
    expect(json(create).status).toBe("in-progress");

    /* --- 3. dial ---------------------------------------------------- */

    await worker.runOnce("appointment-walkthrough");

    const contacts = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, campaignId))
      .orderBy(asc(campaignContacts.position));
    expect(contacts).toHaveLength(2);
    expect(contacts.every((contact) => contact.status === "contact.dispatched")).toBe(true);
    expect(contacts.every((contact) => contact.callId !== null)).toBe(true);

    /* --- 4. each Call carries ITS OWN values ------------------------ */

    const [adaCall] = await database.db.select().from(calls).where(eq(calls.id, contacts[0]!.callId!));
    const [samCall] = await database.db.select().from(calls).where(eq(calls.id, contacts[1]!.callId!));

    expect(readVariableValues(adaCall!.assistantOverrides)).toEqual({
      name: "Ada",
      appointment_date: "August 21 at 10:00 AM",
      location: "Market Street",
    });
    expect(readVariableValues(samCall!.assistantOverrides)).toEqual({
      name: "Sam",
      appointment_date: "August 22 at 2:30 PM",
      location: "Mission Street",
    });

    // The destinations are not crossed either -- the right details went to the right person.
    expect((adaCall!.customer as Json).number).toBe("+14155550100");
    expect((samCall!.customer as Json).number).toBe("+14155550101");

    /* --- 5. what each person actually hears ------------------------- */

    const adaMessage = renderForContact(
      VOICEMAIL_TEMPLATE, adaCall!.assistantOverrides ?? {},
      { callId: adaCall!.id, number: "+14155550100" },
    );
    const samMessage = renderForContact(
      VOICEMAIL_TEMPLATE, samCall!.assistantOverrides ?? {},
      { callId: samCall!.id, number: "+14155550101" },
    );

    expect(adaMessage).toBe(
      "Hi Ada, this is a reminder about your appointment on August 21 at 10:00 AM at Market Street. "
      + "Please contact us if you need to reschedule.",
    );
    expect(samMessage).toBe(
      "Hi Sam, this is a reminder about your appointment on August 22 at 2:30 PM at Mission Street. "
      + "Please contact us if you need to reschedule.",
    );
    // No placeholder survived, and neither message mentions the other person's appointment.
    for (const message of [adaMessage, samMessage]) expect(message).not.toContain("{{");
    expect(adaMessage).not.toContain("Mission Street");
    expect(samMessage).not.toContain("Market Street");

    /* --- 6. one human, one machine ---------------------------------- */

    // Ada picks up.
    await database.db.transaction(async (tx) => {
      await callService.transitionTx(tx, orgId, adaCall!.id, "ringing", { actorType: "system" });
      await callService.transitionTx(tx, orgId, adaCall!.id, "in-progress", { actorType: "system" });
    });
    await callService.recordAnswerDetection(orgId, adaCall!.id, {
      kind: "human", source: "runtime-detector", observedAt: new Date(),
    });
    await database.db.transaction(async (tx) => {
      await callService.transitionTx(tx, orgId, adaCall!.id, "ended", {
        actorType: "system", endedReason: "customer-ended-call",
      });
    });

    // Sam's machine takes it, and the voicemail is left.
    await database.db.transaction(async (tx) => {
      await callService.transitionTx(tx, orgId, samCall!.id, "ringing", { actorType: "system" });
      await callService.transitionTx(tx, orgId, samCall!.id, "in-progress", { actorType: "system" });
    });
    await callService.recordAnswerDetection(orgId, samCall!.id, {
      kind: "machine", source: "runtime-detector", observedAt: new Date(),
    });
    await database.db.transaction(async (tx) => {
      await callService.transitionTx(tx, orgId, samCall!.id, "ended", {
        actorType: "system", endedReason: "voicemail",
      });
    });

    await worker.runOnce("appointment-walkthrough");

    /* --- 7. what the operator sees ---------------------------------- */

    const summary = await inject({
      method: "GET", url: `/dashboard/v1/campaigns/${campaignId}?includeCounters=true`,
      headers: { cookie },
    });
    const body = json(summary);

    // Both calls happened, so both contacts completed. Voicemail is a dialed call that
    // reached a real endpoint, not a failure.
    expect(body.contactCounters).toEqual({
      pending: 0, dispatched: 0, completed: 2, failed: 0, skipped: 0, predialFailed: 0,
    });
    expect(body.callMetrics.dialed).toBe(2);
    // ...but only ONE of them was a human. A pickup rate that counted the answering machine
    // would be the number people make spending decisions with, inflated by half.
    expect(body.callMetrics.connected).toBe(1);
    expect(body.callMetrics.voicemail).toBe(1);

    expect(body.status).toBe("ended");
    expect(body.endedReason).toBe("campaign.ended.success");

    /* --- 8. and the contact table explains each one ----------------- */

    const table = await inject({
      method: "GET", url: `/dashboard/v1/campaigns/${campaignId}/contacts`, headers: { cookie },
    });
    const rows = json(table).results as Json[];
    expect(rows.map((row) => [row.name, row.status, row.endedReason])).toEqual([
      ["Ada", "contact.completed", "customer-ended-call"],
      ["Sam", "contact.completed", "voicemail"],
    ]);
    // The dashboard surface returns each contact's variables, which is what lets a duplicate
    // of this campaign rebuild the same personalized audience.
    expect(rows[0]!.variableValues).toEqual({
      appointment_date: "August 21 at 10:00 AM", location: "Market Street",
    });
  }, 180_000);

  it("keeps a contact's variables out of the campaign-level overrides", async () => {
    // The guide sets no campaign-wide variables at all -- everything is per contact. A merge
    // bug that promoted one contact's values to the campaign would give every remaining call
    // the first person's appointment.
    const create = await inject({
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: {
        name: "No campaign-level values",
        assistantId,
        phoneNumberId,
        customers: parseCampaignCsv(GUIDE_CSV).rows.map((row) => ({
          number: row.number,
          name: row.name,
          assistantOverrides: { variableValues: row.variableValues },
        })),
      },
    });
    const body = json(create);
    expect(body.assistantOverrides).toBeUndefined();

    const merged = buildCallInputOverrides({
      targetKind: "assistant",
      campaignAssistantOverrides: {},
      campaignSquadOverrides: {},
      contactAssistantOverrides: { variableValues: { appointment_date: "August 21 at 10:00 AM" } },
      contactSquadOverrides: {},
      contactName: "Ada",
    });
    expect(readVariableValues(merged)).toEqual({
      name: "Ada", appointment_date: "August 21 at 10:00 AM",
    });
  }, 120_000);
});
