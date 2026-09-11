import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { asc, eq, sql } from "drizzle-orm";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { Database } from "../../src/common/db/database.js";
import { campaignServerHeaders, campaigns, phoneNumbers } from "../../src/common/db/schema.js";
import { newId } from "../../src/common/security/ids.js";
import { campaignServerHeaderAad } from "../../src/modules/campaigns/campaign-secret-aad.js";
import { PREDIAL_CLIENT, type PredialOutcome } from "../../src/modules/campaigns/campaign-predial.client.js";
import { CampaignWorkerConsumer } from "../../src/modules/campaigns/campaign-worker.consumer.js";
import { OAUTH_TOKEN_CLIENT } from "../../src/modules/credentials/oauth-token.client.js";
import { WEBHOOK_SENDER, type WebhookDeliveryResult } from "../../src/modules/webhooks/webhook-sender.js";
import { createIntegrationAppWith, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Public duplication carries webhook header VALUES, not only their names.
 *
 * `duplicateFromCampaignId` inherits the source's server when the request does not supply one.
 * The source's header values are encrypted in their own table under an AAD bound to the SOURCE
 * campaign id, so they cannot be copied as ciphertext -- they are decrypted inside the create
 * transaction and re-encrypted for the copy. Before this, a copy advertised the header and
 * never sent it: a webhook that lost its credential with no error anywhere.
 *
 * The thing proven is what goes out on the wire. Pre-dial and server-message sends are
 * captured at the outbound seam, after header decryption and credential application, which is
 * the last point before the network and the only honest answer to "was it delivered".
 */

type Json = Record<string, any>;
const json = <T = Json>(response: { body: string }): T => JSON.parse(response.body) as T;

/** Distinctive enough that finding it anywhere it should not be is unambiguous. */
const SOURCE_SECRET = "dup-hdr-secret-7f3a91c2";
const OVERRIDE_SECRET = "dup-hdr-override-5e81b0d4";
const BEARER_TOKEN = "dup-bearer-token-0c9d44aa";

type Captured = { url: string; body: string; headers: Record<string, string> };

const predial = {
  outcome: { decision: "eligible" } as PredialOutcome,
  calls: [] as Captured[],
  async ask(input: Captured) {
    this.calls.push(input);
    return this.outcome;
  },
};

const webhook = {
  outcome: { outcome: "delivered", statusCode: 204 } as WebhookDeliveryResult,
  calls: [] as Captured[],
  async send(input: Captured) {
    this.calls.push(input);
    return this.outcome;
  },
};

const oauth = {
  async acquire() {
    return { accessToken: "unused", tokenType: "Bearer", expiresInSeconds: 300 };
  },
};

let app: NestFastifyApplication;
let database: Database;
let encryption: EncryptionService;
let worker: CampaignWorkerConsumer;
let cookie: string;
let orgId: string;
let assistantId: string;
let phoneNumberId: string;
let v2: Record<string, string>;
let contactOffset = 0;

const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);

/** Header lookup the way a receiver does it: names are case-insensitive. */
function header(captured: Captured, name: string): string | undefined {
  const entry = Object.entries(captured.headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

const nextCustomers = (count = 1) => Array.from({ length: count }, () => {
  contactOffset += 1;
  return { number: `+1415777${String(contactOffset).padStart(4, "0")}` };
});

async function createV2(payload: Json, headers: Json = {}) {
  return inject({ method: "POST", url: "/v2/campaign", headers: { ...v2, ...headers }, payload });
}

async function createSource(overrides: Json = {}) {
  const response = await createV2({
    name: "Header source",
    assistantId,
    phoneNumberId,
    customers: nextCustomers(),
    server: {
      url: "https://hooks.example.com/source",
      headers: { "X-Source-Token": SOURCE_SECRET },
    },
    serverMessages: ["campaign.started"],
    predialPlan: { enabled: true },
    ...overrides,
  });
  expect(response.statusCode, response.body).toBe(201);
  return json(response);
}

async function headerRows(campaignId: string) {
  return database.db.select().from(campaignServerHeaders)
    .where(eq(campaignServerHeaders.campaignId, campaignId))
    .orderBy(asc(campaignServerHeaders.position));
}

/** Everything sent to the outbound seam that concerns one campaign. */
function sendsFor(campaignId: string): Captured[] {
  return [...predial.calls, ...webhook.calls].filter((call) => call.body.includes(campaignId));
}

async function bearerCredential(name: string) {
  const created = await inject({
    method: "POST", url: "/dashboard/v1/credentials", headers: { cookie },
    payload: { kind: "bearer", name, token: BEARER_TOKEN },
  });
  expect(created.statusCode, created.body).toBe(201);
  return json(created).id as string;
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationAppWith([
    { token: PREDIAL_CLIENT, value: predial },
    { token: WEBHOOK_SENDER, value: webhook },
    { token: OAUTH_TOKEN_CLIENT, value: oauth },
  ]);
  database = app.get(Database);
  encryption = app.get(EncryptionService);
  worker = app.get(CampaignWorkerConsumer);

  const signup = await inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email: "dup-headers@example.com", password: "correct-horse-battery-staple", organizationName: "Dup Headers" },
  });
  cookie = sessionCookie(signup.headers["set-cookie"]);
  orgId = json(signup).organization.id;

  const created = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Dup assistant" },
  });
  assistantId = json(created).id;
  const published = await inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);

  phoneNumberId = newId("phoneNumber");
  await database.db.insert(phoneNumbers).values({
    id: phoneNumberId, orgId, provider: "twilio", number: "+14155559100", name: "Dup line",
  });

  const key = await inject({
    method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie },
    payload: { name: "dup-headers", scopes: ["campaign:read", "campaign:write"] },
  });
  expect(key.statusCode).toBe(201);
  v2 = { authorization: `Bearer ${json(key).token}` };
}, 120_000);

afterAll(async () => { await app?.close(); });

beforeEach(() => {
  predial.calls = [];
  webhook.calls = [];
});

describe("inherited header values", () => {
  it("are actually delivered by the copy, on pre-dial and on server messages", async () => {
    const source = await createSource();
    const response = await createV2({ name: "Inherited copy", duplicateFromCampaignId: source.id });
    expect(response.statusCode, response.body).toBe(201);
    const copy = json(response);

    await worker.runOnce("dup-headers");

    const sends = sendsFor(copy.id);
    const predialSend = predial.calls.find((call) => call.body.includes(copy.id));
    const started = webhook.calls.find((call) => call.body.includes(copy.id) && JSON.parse(call.body).type === "campaign.started");
    expect(predialSend, "the copy's pre-dial request").toBeDefined();
    expect(started, "the copy's campaign.started").toBeDefined();
    for (const send of sends) {
      expect(send.url).toBe("https://hooks.example.com/source");
      expect(header(send, "X-Source-Token")).toBe(SOURCE_SECRET);
    }
  });

  it("are re-encrypted for the copy, never shared as the source's ciphertext", async () => {
    const source = await createSource();
    const copy = json(await createV2({ name: "Separate ciphertext", duplicateFromCampaignId: source.id }));

    const [sourceRow] = await headerRows(source.id);
    const [copyRow] = await headerRows(copy.id);
    expect(sourceRow && copyRow).toBeTruthy();
    expect(copyRow!.id).not.toBe(sourceRow!.id);
    expect(copyRow!.campaignId).toBe(copy.id);
    expect(copyRow!.name).toBe("X-Source-Token");
    expect(copyRow!.valueCiphertext).not.toEqual(sourceRow!.valueCiphertext);
    expect(copyRow!.valueIv).not.toEqual(sourceRow!.valueIv);

    const sealed = (row: typeof copyRow) => ({
      ciphertext: row!.valueCiphertext, iv: row!.valueIv, tag: row!.valueTag, keyVersion: row!.valueKeyVersion,
    });
    // Each row opens only under its own campaign's AAD. A copied ciphertext would open under
    // the source's and fail under the copy's -- the inverse of what is asserted here.
    expect(encryption.decrypt(sealed(copyRow), campaignServerHeaderAad(orgId, copy.id))).toBe(SOURCE_SECRET);
    expect(() => encryption.decrypt(sealed(copyRow), campaignServerHeaderAad(orgId, source.id))).toThrow();
    expect(() => encryption.decrypt(sealed(sourceRow), campaignServerHeaderAad(orgId, copy.id))).toThrow();
  });

  it("inherit the source's credential along with its headers", async () => {
    const credentialId = await bearerCredential("Source bearer");
    const source = await createSource({
      server: {
        url: "https://hooks.example.com/source",
        credentialId,
        headers: { "X-Source-Token": SOURCE_SECRET },
      },
    });
    const copy = json(await createV2({ name: "Inherited credential", duplicateFromCampaignId: source.id }));
    expect(copy.server.credentialId).toBe(credentialId);

    await worker.runOnce("dup-headers");
    const sends = sendsFor(copy.id);
    expect(sends.length).toBeGreaterThan(0);
    for (const send of sends) {
      expect(header(send, "Authorization")).toBe(`Bearer ${BEARER_TOKEN}`);
      expect(header(send, "X-Source-Token")).toBe(SOURCE_SECRET);
    }
  });

  it("copy only what the source actually sends, not a name it never stored a value for", async () => {
    // The source was created with one header left empty, which the write path drops. It never
    // sent that header, so the copy must not advertise it either.
    const source = await createSource({
      server: {
        url: "https://hooks.example.com/source",
        headers: { "X-Source-Token": SOURCE_SECRET, "X-Empty": "" },
      },
    });
    expect((await headerRows(source.id)).map((row) => row.name)).toEqual(["X-Source-Token"]);

    const copy = json(await createV2({ name: "Only real headers", duplicateFromCampaignId: source.id }));
    expect(copy.server.headers).toEqual({ "X-Source-Token": "" });
    expect((await headerRows(copy.id)).map((row) => row.name)).toEqual(["X-Source-Token"]);
  });

  it("refuse the duplicate, creating nothing, when a source value cannot be decrypted", async () => {
    const source = await createSource();
    // Damage the stored tag: authentication fails exactly as it would after a botched key
    // rotation or a tampered row.
    await database.db.update(campaignServerHeaders)
      .set({ valueTag: Buffer.alloc(16, 0).toString("base64") as never })
      .where(eq(campaignServerHeaders.campaignId, source.id));

    const before = await database.db.select({ id: campaigns.id }).from(campaigns);
    const response = await createV2({ name: "Undecryptable", duplicateFromCampaignId: source.id });
    expect(response.statusCode).toBe(409);
    expect(json(response).code ?? json(response).error?.code ?? response.body)
      .toContain("CAMPAIGN_DUPLICATE_SERVER_HEADER_UNAVAILABLE");
    expect(response.body).not.toContain(SOURCE_SECRET);
    const after = await database.db.select({ id: campaigns.id }).from(campaigns);
    expect(after).toHaveLength(before.length);
  });
});

describe("explicit destination configuration overrides inheritance", () => {
  it("replaces the source's headers with the ones supplied", async () => {
    const source = await createSource();
    const copy = json(await createV2({
      name: "Override headers",
      duplicateFromCampaignId: source.id,
      server: { url: "https://hooks.example.com/override", headers: { "X-Override": OVERRIDE_SECRET } },
      serverMessages: ["campaign.started"],
    }));

    expect((await headerRows(copy.id)).map((row) => row.name)).toEqual(["X-Override"]);
    await worker.runOnce("dup-headers");
    const started = webhook.calls.find((call) => call.body.includes(copy.id));
    expect(started).toBeDefined();
    expect(started!.url).toBe("https://hooks.example.com/override");
    expect(header(started!, "X-Override")).toBe(OVERRIDE_SECRET);
    expect(header(started!, "X-Source-Token")).toBeUndefined();
  });

  it("replaces the source's headers with a credential when only a credential is supplied", async () => {
    const source = await createSource();
    const credentialId = await bearerCredential("Override bearer");
    const copy = json(await createV2({
      name: "Override credential",
      duplicateFromCampaignId: source.id,
      server: { url: "https://hooks.example.com/source", credentialId },
    }));

    expect(copy.server.credentialId).toBe(credentialId);
    expect(await headerRows(copy.id)).toHaveLength(0);
    await worker.runOnce("dup-headers");
    const sends = sendsFor(copy.id);
    expect(sends.length).toBeGreaterThan(0);
    for (const send of sends) {
      expect(header(send, "Authorization")).toBe(`Bearer ${BEARER_TOKEN}`);
      expect(header(send, "X-Source-Token")).toBeUndefined();
    }
  });

  it("does not revive a source value for a header supplied with no value", async () => {
    // An explicit server is the whole server. A blank value there is the caller's, dropped as
    // any blank value is -- it is not a request to fill that header in from the source.
    const source = await createSource();
    const copy = json(await createV2({
      name: "Blank explicit header",
      duplicateFromCampaignId: source.id,
      server: { url: "https://hooks.example.com/source", headers: { "X-Source-Token": "" } },
    }));
    expect(await headerRows(copy.id)).toHaveLength(0);
  });
});

describe("dashboard lineage stays lineage-only", () => {
  it("never inherits header values, even for a header of the same name", async () => {
    const source = await createSource();
    const response = await inject({
      method: "POST", url: "/dashboard/v1/campaigns", headers: { cookie },
      payload: {
        name: "Wizard copy",
        assistantId,
        phoneNumberId,
        customers: nextCustomers(),
        server: { url: "https://hooks.example.com/source", headers: { "X-Source-Token": "" } },
        duplicatedFromCampaignId: source.id,
      },
    });
    expect(response.statusCode, response.body).toBe(201);
    const copy = json(response);
    // The operator has to re-enter a write-only value; the dashboard route does not supply it.
    expect(await headerRows(copy.id)).toHaveLength(0);
    const [row] = await database.db.select().from(campaigns).where(eq(campaigns.id, copy.id));
    expect(row!.duplicatedFromCampaignId).toBe(source.id);
  });
});

describe("idempotent duplicate replay", () => {
  it("returns the same copy and writes its headers once", async () => {
    const source = await createSource();
    const payload = { name: "Replayed copy", duplicateFromCampaignId: source.id };
    const first = await createV2(payload, { "idempotency-key": "dup-headers-replay-1" });
    const second = await createV2(payload, { "idempotency-key": "dup-headers-replay-1" });
    expect(first.statusCode).toBe(201);
    expect(json(second).id).toBe(json(first).id);
    expect(second.body).not.toContain(SOURCE_SECRET);
    expect(await headerRows(json(first).id)).toHaveLength(1);

    const conflicting = await createV2(
      { ...payload, name: "Different body, same key" },
      { "idempotency-key": "dup-headers-replay-1" },
    );
    expect(conflicting.statusCode).toBe(409);
    expect(await headerRows(json(first).id)).toHaveLength(1);
  });
});

describe("no secret leakage", () => {
  it("never returns a header value from any read or write", async () => {
    const source = await createSource();
    const create = await createV2({ name: "Leak check", duplicateFromCampaignId: source.id });
    const copy = json(create);
    expect(copy.server.headers).toEqual({ "X-Source-Token": "" });

    const reads = [
      create,
      await inject({ method: "GET", url: `/v2/campaign/${copy.id}`, headers: v2 }),
      await inject({ method: "GET", url: "/v2/campaign", headers: v2 }),
      await inject({ method: "GET", url: `/v2/campaign/${copy.id}/contacts`, headers: v2 }),
      await inject({ method: "GET", url: `/dashboard/v1/campaigns/${copy.id}`, headers: { cookie } }),
      await inject({ method: "GET", url: "/dashboard/v1/campaigns", headers: { cookie } }),
      await inject({ method: "GET", url: `/dashboard/v1/campaigns/${copy.id}/contacts`, headers: { cookie } }),
    ];
    for (const read of reads) {
      expect(read.statusCode, read.body).toBeLessThan(300);
      expect(read.body).not.toContain(SOURCE_SECRET);
    }
  });

  it("stores a header value nowhere in plaintext -- not in any table", async () => {
    // Every table, not a list of the ones expected to matter: a leak lands where nobody thought
    // to look. Runs after the other suites in this file, so every path above has written.
    const source = await createSource();
    await createV2({ name: "Leak scan copy", duplicateFromCampaignId: source.id });
    await worker.runOnce("dup-headers");

    const result: any = await database.db.execute(sql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`);
    const tables = ((result.rows ?? result) as Array<{ table_name: string }>).map((row) => row.table_name);
    expect(tables.length).toBeGreaterThan(20);

    const hits: string[] = [];
    for (const table of tables) {
      for (const secret of [SOURCE_SECRET, OVERRIDE_SECRET, BEARER_TOKEN]) {
        const found: any = await database.db.execute(sql.raw(
          `SELECT count(*)::int AS n FROM "${table}" t WHERE t::text LIKE '%${secret}%'`,
        ));
        const n = ((found.rows ?? found) as Array<{ n: number }>)[0]?.n ?? 0;
        if (n > 0) hits.push(`${table}: ${secret}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
