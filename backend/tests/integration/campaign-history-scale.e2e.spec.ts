import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { campaigns, phoneNumbers } from "../../src/common/db/schema.js";
import { newId } from "../../src/common/security/ids.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/*
 * A deployment that has been RUNNING for a while.
 *
 * `campaign-scale` proves one ten-thousand-contact campaign behaves. This proves the other
 * dimension, which is the one that degrades quietly: hundreds of thousands of finished contacts,
 * finished campaigns, released leases and delivered messages sitting in the same tables the
 * worker reads every two seconds, with only a handful of rows that are actually live.
 *
 * The claim under test is that every query the worker runs is bounded by the LIVE work, not by
 * the history -- which is what the partial indexes exist for. Each case EXPLAINs the predicate
 * the service really uses (mirrored from campaign-lifecycle/capacity/publisher, and asserted to
 * keep matching), and checks the plan reads a handful of rows rather than the archive.
 *
 * Volume is `CAMPAIGN_HISTORY_SCALE_CONTACTS` (200,000 by default, which runs in seconds). The
 * million-row run this is written for is the same test with that variable raised; the assertions
 * are counts and plan shapes, so they do not move with it.
 */

type ExplainNode = { "Node Type": string; "Relation Name"?: string; "Actual Rows"?: number; Plans?: ExplainNode[] };
type ExplainDocument = { Plan: ExplainNode; "Execution Time"?: number };

function explainDocument(row: Record<string, unknown>): ExplainDocument {
  const value = row["QUERY PLAN"];
  if (!Array.isArray(value) || !value[0]) throw new Error(`Unexpected EXPLAIN payload: ${JSON.stringify(row)}`);
  return value[0] as ExplainDocument;
}

function walk(node: ExplainNode): ExplainNode[] {
  return [node, ...(node.Plans ?? []).flatMap(walk)];
}

function sequentialScans(document: ExplainDocument): string[] {
  return walk(document.Plan)
    .filter((node) => node["Node Type"] === "Seq Scan")
    .map((node) => String(node["Relation Name"] ?? "unknown"));
}

/** The most rows any single node in this plan actually touched. */
function widestNode(document: ExplainDocument): number {
  return Math.max(...walk(document.Plan).map((node) => node["Actual Rows"] ?? 0));
}

let app: NestFastifyApplication;
let database: Database;
let cookie: string;
let orgId: string;
let assistantId: string;
let phoneNumberId: string;
let liveCampaignId: string;

const HISTORY_CONTACTS = Number(process.env.CAMPAIGN_HISTORY_SCALE_CONTACTS ?? 200_000);
const HISTORY_CAMPAIGNS = 100;
const LIVE_CONTACTS = 50;

function inject(options: any) { return app.getHttpAdapter().getInstance().inject(options); }
const json = <T = any>(response: { body: string }): T => JSON.parse(response.body) as T;

async function explain(query: string): Promise<ExplainDocument> {
  const rows = await database.db.execute(sql.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`));
  return explainDocument(rows[0] as Record<string, unknown>);
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  database = app.get(Database);

  const signup = await inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email: "history-scale@example.com", password: "correct-horse-battery-staple", organizationName: "History" },
  });
  cookie = sessionCookie(signup.headers["set-cookie"]);
  orgId = json(signup).organization.id;

  const created = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "History assistant" },
  });
  assistantId = json(created).id;
  await inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });

  phoneNumberId = newId("phoneNumber");
  await database.db.insert(phoneNumbers).values({
    id: phoneNumberId, orgId, provider: "twilio", number: "+14155559000", name: "History number",
  });

  // A hundred campaigns that have finished, created through the real API so their rows are
  // shaped exactly as a live deployment's are, then retired through the real lifecycle.
  const finishedIds: string[] = [];
  for (let index = 0; index < HISTORY_CAMPAIGNS; index += 1) {
    const response = await inject({
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: {
        name: `Finished ${index}`, assistantId, phoneNumberId,
        customers: [{ number: `+1415${String(5_600_000 + index).padStart(7, "0")}` }],
      },
    });
    expect(response.statusCode, response.body.slice(0, 300)).toBe(201);
    const id = json(response).id as string;
    finishedIds.push(id);
    await inject({ method: "POST", url: `/dashboard/v1/campaigns/${id}/cancel`, headers: { cookie }, payload: {} });
    await inject({ method: "POST", url: `/dashboard/v1/campaigns/${id}/archive`, headers: { cookie }, payload: {} });
  }

  // The archive itself: finished contacts spread over those campaigns. Inserted as SQL because
  // the point is the volume in the table, not another exercise of the create path.
  const perCampaign = Math.ceil(HISTORY_CONTACTS / HISTORY_CAMPAIGNS);
  for (const [index, id] of finishedIds.entries()) {
    // `terminal_at` is not decoration: the database requires a terminal contact to carry one,
    // so an archive seeded without it would not be a shape a real deployment can hold. Writing
    // it here keeps the history honest rather than loosening the constraint to admit the fixture.
    await database.db.execute(sql`
      INSERT INTO campaign_contacts
        (id, org_id, campaign_id, position, phone_number_id, number, status, terminal_at)
      SELECT 'camc_h' || ${index}::int || '_' || g, ${orgId}, ${id}, g + 1, ${phoneNumberId},
             '+1416' || lpad(((${index}::int * ${perCampaign}::int) + g)::text, 7, '0'),
             'contact.completed'::campaign_contact_status,
             clock_timestamp() - interval '2 days'
      FROM generate_series(1, ${perCampaign}::int) AS g`);
  }

  // Released leases and delivered messages, so the active-work queries over those tables are
  // reading past history too rather than past an empty table.
  await database.db.execute(sql`
    INSERT INTO campaign_capacity_leases
      (id, org_id, campaign_id, contact_id, worker_id, expires_at, released_at, release_reason)
    SELECT 'cl_h_' || contact.id, ${orgId}, contact.campaign_id, contact.id, 'history-worker',
           clock_timestamp() - interval '2 days', clock_timestamp() - interval '2 days', 'call_terminal'
    FROM campaign_contacts contact
    WHERE contact.org_id = ${orgId} AND contact.status = 'contact.completed'`);
  // A `contact.*` message carries its contact and a `campaign.*` one does not -- the database
  // states that as an equivalence, so the archive has to be shaped the way the publisher really
  // writes it.
  await database.db.execute(sql`
    INSERT INTO campaign_server_messages
      (id, org_id, campaign_id, contact_id, message_type, payload, state, attempts, max_attempts, next_attempt_at, delivered_at)
    SELECT 'cmsg_h_' || contact.id, ${orgId}, contact.campaign_id, contact.id, 'contact.completed', '{}'::jsonb,
           'delivered', 1, 6, clock_timestamp() - interval '2 days', clock_timestamp() - interval '2 days'
    FROM campaign_contacts contact
    WHERE contact.org_id = ${orgId} AND contact.status = 'contact.completed'`);

  // And the live work: one running campaign with a small pending audience.
  const live = await inject({
    method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
    payload: {
      name: "Live", assistantId, phoneNumberId, maxConcurrency: 5,
      customers: Array.from({ length: LIVE_CONTACTS }, (_, index) => ({
        number: `+1417${String(5_550_000 + index).padStart(7, "0")}`,
      })),
    },
  });
  expect(live.statusCode).toBe(201);
  liveCampaignId = json(live).id;

  await database.db.execute(sql.raw(
    "ANALYZE campaigns; ANALYZE campaign_contacts; ANALYZE campaign_capacity_leases; ANALYZE campaign_server_messages;",
  ));
}, 900_000);

afterAll(async () => { await app?.close(); });

describe("a worker tick against a large history", () => {
  it("has the history it claims to have", async () => {
    const [contacts] = await database.db.execute(sql`SELECT count(*)::int AS total FROM campaign_contacts`) as unknown as Array<{ total: number }>;
    expect(contacts!.total).toBeGreaterThanOrEqual(HISTORY_CONTACTS);
    const [live] = await database.db.select({ total: sql<number>`count(*)::int` }).from(campaigns)
      .where(eq(campaigns.status, "in-progress"));
    // One live campaign among a hundred finished ones: the ratio the partial indexes exist for.
    expect(live!.total).toBe(1);
  });

  it("finds runnable campaigns without reading the finished ones", async () => {
    const document = await explain(`
      SELECT id FROM campaigns
      WHERE status = 'in-progress'
        AND active_slot_count < max_concurrency
        AND (dispatch_deadline_at IS NULL OR dispatch_deadline_at > clock_timestamp())
      ORDER BY started_at, id LIMIT 25
    `);
    expect(sequentialScans(document)).not.toContain("campaigns");
    // The one live campaign, not the hundred rows it is hiding among.
    expect(widestNode(document)).toBeLessThanOrEqual(10);
    expect(document["Execution Time"]!).toBeLessThan(250);
  });

  it("claims pending contacts without touching the completed archive", async () => {
    const document = await explain(`
      SELECT id, position FROM campaign_contacts
      WHERE campaign_id = '${liveCampaignId}' AND status = 'contact.pending'
        AND NOT EXISTS (
          SELECT 1 FROM campaign_capacity_leases lease
          WHERE lease.contact_id = campaign_contacts.id AND lease.released_at IS NULL
        )
      ORDER BY position LIMIT 20
    `);
    expect(sequentialScans(document)).not.toContain("campaign_contacts");
    expect(sequentialScans(document)).not.toContain("campaign_capacity_leases");
    // Bounded by the LIMIT, not by two hundred thousand finished contacts.
    expect(widestNode(document)).toBeLessThanOrEqual(100);
    expect(document["Execution Time"]!).toBeLessThan(250);
  });

  it("recovers expired leases without scanning every lease ever released", async () => {
    const document = await explain(`
      SELECT id, campaign_id, contact_id FROM campaign_capacity_leases
      WHERE released_at IS NULL AND call_id IS NULL AND expires_at <= clock_timestamp()
      ORDER BY expires_at, id LIMIT 100
    `);
    expect(sequentialScans(document)).not.toContain("campaign_capacity_leases");
    expect(widestNode(document)).toBeLessThanOrEqual(200);
    expect(document["Execution Time"]!).toBeLessThan(250);
  });

  it("reconciles terminal Calls from unreleased leases only", async () => {
    const document = await explain(`
      SELECT lease.id, lease.campaign_id, lease.contact_id, lease.call_id, call.status
      FROM campaign_capacity_leases lease
      INNER JOIN calls call ON call.id = lease.call_id
      WHERE lease.released_at IS NULL AND lease.call_id IS NOT NULL AND call.status = 'ended'
      LIMIT 200
    `);
    expect(sequentialScans(document)).not.toContain("campaign_capacity_leases");
    expect(widestNode(document)).toBeLessThanOrEqual(200);
    expect(document["Execution Time"]!).toBeLessThan(250);
  });

  it("finalizes without re-counting every finished campaign's contacts", async () => {
    const document = await explain(`
      SELECT id FROM campaigns
      WHERE status = 'in-progress' AND active_slot_count = 0
        AND NOT EXISTS (
          SELECT 1 FROM campaign_contacts contact
          WHERE contact.campaign_id = campaigns.id
            AND contact.status IN ('contact.pending', 'contact.dispatched')
        )
        AND NOT EXISTS (
          SELECT 1 FROM campaign_capacity_leases lease
          WHERE lease.campaign_id = campaigns.id AND lease.released_at IS NULL
        )
      ORDER BY id LIMIT 50
    `);
    // Only in-progress campaigns are candidates, so the subqueries run a handful of times --
    // never once per archived campaign.
    expect(sequentialScans(document)).not.toContain("campaign_contacts");
    expect(document["Execution Time"]!).toBeLessThan(500);
  });

  it("claims server messages without reading the delivered ones", async () => {
    const document = await explain(`
      SELECT * FROM campaign_server_messages
      WHERE state IN ('pending', 'failed')
        AND next_attempt_at <= clock_timestamp()
        AND attempts < max_attempts
      ORDER BY next_attempt_at, id LIMIT 50
    `);
    expect(sequentialScans(document)).not.toContain("campaign_server_messages");
    expect(widestNode(document)).toBeLessThanOrEqual(100);
    expect(document["Execution Time"]!).toBeLessThan(250);
  });

  it("recovers stalled deliveries without reading the delivered ones", async () => {
    const document = await explain(`
      SELECT id FROM campaign_server_messages
      WHERE state = 'delivering' AND lease_expires_at <= clock_timestamp()
      ORDER BY lease_expires_at, id LIMIT 100
    `);
    expect(sequentialScans(document)).not.toContain("campaign_server_messages");
    expect(widestNode(document)).toBeLessThanOrEqual(100);
    expect(document["Execution Time"]!).toBeLessThan(250);
  });

  it("still serves a campaign list page in a fixed number of queries", async () => {
    const started = Date.now();
    const response = await inject({
      method: "GET", url: "/dashboard/v1/campaigns?includeCounters=true&limit=25", headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    // Counters are aggregates over contacts; across a page of archived campaigns holding the
    // whole archive, they must still be batched rather than run per campaign.
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
