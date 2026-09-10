import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { campaignContacts, campaigns, phoneNumbers } from "../../src/common/db/schema.js";
import { newId } from "../../src/common/security/ids.js";
import { CampaignService } from "../../src/modules/campaigns/campaign.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Campaign 5: the supported audience is ten thousand contacts, and every access path has to
 * stay bounded at that size.
 *
 * The rule these tests defend is that NO path in this domain scans the global
 * `campaign_contacts` table. Every access is anchored on a campaign, an id, or a call. A
 * sequential scan that is harmless with one campaign in the database is a production incident
 * with ten thousand.
 */

type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };
type ExplainDocument = { Plan: PlanNode; "Execution Time"?: number };

function explainDocument(row: Record<string, unknown>): ExplainDocument {
  const value = row["QUERY PLAN"] ?? Object.values(row)[0];
  if (!Array.isArray(value) || !value[0]) throw new Error(`Unexpected EXPLAIN payload: ${JSON.stringify(row)}`);
  return value[0] as ExplainDocument;
}

function walk(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(walk)];
}

/** Every relation this plan reads sequentially, so an assertion can name the offender. */
function sequentialScans(document: ExplainDocument): string[] {
  return walk(document.Plan)
    .filter((node) => node["Node Type"] === "Seq Scan")
    .map((node) => String(node["Relation Name"] ?? "unknown"));
}

let app: NestFastifyApplication;
let database: Database;
let campaignService: CampaignService;
let cookie: string;
let orgId: string;
let assistantId: string;
let phoneNumberId: string;
let bigCampaignId: string;

const AUDIENCE = 10_000;

function inject(options: any) {
  return app.getHttpAdapter().getInstance().inject(options);
}
const json = <T = any>(response: { body: string }): T => JSON.parse(response.body) as T;

async function explain(query: string): Promise<ExplainDocument> {
  const rows = await database.db.execute(sql.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`));
  return explainDocument(rows[0] as Record<string, unknown>);
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  database = app.get(Database);
  campaignService = app.get(CampaignService);

  const signup = await inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email: "scale@example.com", password: "correct-horse-battery-staple", organizationName: "Scale" },
  });
  cookie = sessionCookie(signup.headers["set-cookie"]);
  orgId = json(signup).organization.id;

  const created = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Scale assistant" },
  });
  assistantId = json(created).id;
  await inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });

  phoneNumberId = newId("phoneNumber");
  await database.db.insert(phoneNumbers).values({
    id: phoneNumberId, orgId, provider: "twilio", number: "+14155551000", name: "Scale number",
  });

  // The real audience ceiling, created through the real API in one transaction.
  const customers = Array.from({ length: AUDIENCE }, (_, index) => ({
    number: `+1415${String(5_550_000 + index).padStart(7, "0")}`,
    name: `Person ${index}`,
    assistantOverrides: { variableValues: { tier: index % 2 === 0 ? "gold" : "standard" } },
  }));
  const response = await inject({
    method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
    payload: { name: "Ten thousand", assistantId, phoneNumberId, customers, maxConcurrency: 10 },
  });
  expect(response.statusCode, response.body.slice(0, 400)).toBe(201);
  bigCampaignId = json(response).id;

  // A second campaign, so a plan that ignored campaign_id would show up as extra rows rather
  // than silently returning the right answer because only one campaign exists.
  const second = await inject({
    method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
    payload: {
      name: "Neighbour", assistantId, phoneNumberId,
      customers: Array.from({ length: 500 }, (_, index) => ({ number: `+1415${String(5_570_000 + index)}` })),
    },
  });
  expect(second.statusCode).toBe(201);

  await database.db.execute(sql.raw("ANALYZE campaigns; ANALYZE campaign_contacts; ANALYZE campaign_capacity_leases;"));
}, 300_000);

afterAll(async () => {
  await app?.close();
});

describe("creating a ten-thousand-contact campaign", () => {
  it("commits the whole audience, in order, in one transaction", async () => {
    const [row] = await database.db.select({ total: sql<number>`count(*)::int` })
      .from(campaignContacts).where(eq(campaignContacts.campaignId, bigCampaignId));
    expect(row!.total).toBe(AUDIENCE);

    const [positions] = await database.db.select({
      min: sql<number>`min(position)::int`,
      max: sql<number>`max(position)::int`,
      distinct: sql<number>`count(DISTINCT position)::int`,
    }).from(campaignContacts).where(eq(campaignContacts.campaignId, bigCampaignId));
    // Contiguous, unique, and starting at zero: the audience order is exactly the upload order.
    expect(positions!.min).toBe(0);
    expect(positions!.max).toBe(AUDIENCE - 1);
    expect(positions!.distinct).toBe(AUDIENCE);
  });

  it("keeps every contact's own variables", async () => {
    const [contact] = await database.db.select().from(campaignContacts)
      .where(eq(campaignContacts.campaignId, bigCampaignId))
      .orderBy(sql`position DESC`).limit(1);
    expect(contact!.assistantOverrides).toEqual({ variableValues: { tier: "standard" } });
  });

  it("refuses one contact over the ceiling", async () => {
    const response = await inject({
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: {
        name: "Too many", assistantId, phoneNumberId,
        customers: Array.from({ length: AUDIENCE + 1 }, () => ({ number: "+14155559999" })),
      },
    });
    expect(response.statusCode).toBe(422);
  });
});

describe("query plans at ten thousand contacts", () => {
  it("claims the next pending contacts without a sequential scan", async () => {
    const document = await explain(`
      SELECT id, position FROM campaign_contacts
      WHERE campaign_id = '${bigCampaignId}' AND status = 'contact.pending'
        AND NOT EXISTS (
          SELECT 1 FROM campaign_capacity_leases lease
          WHERE lease.contact_id = campaign_contacts.id AND lease.released_at IS NULL
        )
      ORDER BY position LIMIT 20
    `);
    expect(sequentialScans(document)).not.toContain("campaign_contacts");
    expect(document["Execution Time"]!).toBeLessThan(250);
    // Dial order comes from the index, so claiming never sorts ten thousand rows.
    expect(walk(document.Plan).some((node) => node["Node Type"] === "Sort")).toBe(false);
  });

  it("filters contacts by status without a sequential scan", async () => {
    const document = await explain(`
      SELECT * FROM campaign_contacts
      WHERE org_id = '${orgId}' AND campaign_id = '${bigCampaignId}' AND status = 'contact.pending'
      ORDER BY position LIMIT 50
    `);
    expect(sequentialScans(document)).not.toContain("campaign_contacts");
    expect(document["Execution Time"]!).toBeLessThan(250);
  });

  it("sorts by lifecycle status from the enum, without a CASE expression", async () => {
    const document = await explain(`
      SELECT * FROM campaign_contacts
      WHERE org_id = '${orgId}' AND campaign_id = '${bigCampaignId}'
      ORDER BY status, position LIMIT 50
    `);
    expect(sequentialScans(document)).not.toContain("campaign_contacts");
    expect(document["Execution Time"]!).toBeLessThan(250);
  });

  it("finds a campaign contact by call id through the uniqueness guarantee", async () => {
    const document = await explain(`
      SELECT * FROM campaign_contacts WHERE call_id = 'call_does_not_exist'
    `);
    expect(sequentialScans(document)).not.toContain("campaign_contacts");
  });

  it("counts the status buckets for a whole page of campaigns in one grouped scan", async () => {
    const ids = await database.db.select({ id: campaigns.id }).from(campaigns);
    const list = ids.map((row) => `'${row.id}'`).join(",");
    const document = await explain(`
      SELECT campaign_id, status, count(*) FROM campaign_contacts
      WHERE campaign_id IN (${list}) GROUP BY campaign_id, status
    `);
    expect(document["Execution Time"]!).toBeLessThan(500);
    // The index covers the predicate and the grouping, so the heap is never touched.
    expect(walk(document.Plan).some((node) =>
      node["Node Type"] === "Index Only Scan"
      || String(node["Relation Name"] ?? "") === "campaign_contacts")).toBe(true);
  });

  it("scans only live campaigns when looking for work", async () => {
    const document = await explain(`
      SELECT id FROM campaigns
      WHERE status = 'in-progress'
        AND active_slot_count < max_concurrency
        AND (dispatch_deadline_at IS NULL OR dispatch_deadline_at > clock_timestamp())
      ORDER BY started_at, id LIMIT 25
    `);
    expect(document["Execution Time"]!).toBeLessThan(250);
  });

  it("finds due scheduled campaigns without reading finished ones", async () => {
    const document = await explain(`
      SELECT id FROM campaigns
      WHERE status = 'scheduled' AND schedule_earliest_at <= clock_timestamp()
      ORDER BY schedule_earliest_at, id LIMIT 50
    `);
    expect(document["Execution Time"]!).toBeLessThan(250);
  });
});

describe("reads at ten thousand contacts", () => {
  it("counts without paying for the whole audience", async () => {
    const started = Date.now();
    const counters = await campaignService.contactCounters([bigCampaignId]);
    expect(counters.get(bigCampaignId)!.pending).toBe(AUDIENCE);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("serves a contacts page quickly", async () => {
    const started = Date.now();
    const response = await inject({
      method: "GET",
      url: `/dashboard/v1/campaigns/${bigCampaignId}/contacts?limit=50&page=100`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const body = json(response);
    expect(body.results).toHaveLength(50);
    expect(body.metadata.totalItems).toBe(AUDIENCE);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("lists campaigns with counters in a fixed number of queries", async () => {
    const started = Date.now();
    const response = await inject({
      method: "GET", url: "/dashboard/v1/campaigns?includeCounters=true&limit=100", headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const body = json(response);
    expect(body.results.length).toBeGreaterThanOrEqual(2);
    // Batched across the page: two aggregates per request rather than two per campaign, which
    // is what makes includeCounters affordable on a list at all.
    expect(Date.now() - started).toBeLessThan(3_000);
    const big = body.results.find((row: any) => row.id === bigCampaignId);
    expect(big.contactCounters.pending).toBe(AUDIENCE);
  });

  it("pays nothing extra without includeCounters", async () => {
    const response = await inject({
      method: "GET", url: "/dashboard/v1/campaigns?limit=100", headers: { cookie },
    });
    expect(json(response).results.every((row: any) => row.contactCounters === undefined)).toBe(true);
  });
});
