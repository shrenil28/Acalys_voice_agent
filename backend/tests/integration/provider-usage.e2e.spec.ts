import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { ProviderUsageService } from "../../src/modules/usage/provider-usage.service.js";
import { Database } from "../../src/common/db/database.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";
import { json, signup, uploadFile } from "../helpers/files-kb-fixtures.js";

/**
 * What an organization used, and whose account bore it.
 *
 * These assertions are about money. The failure they exist to prevent is not a crash -- it is
 * a number that is quietly wrong, which nothing downstream can detect and which surfaces as a
 * disputed invoice weeks later.
 */
describe.sequential("provider usage recording", () => {
  let app: NestFastifyApplication;
  let usage: ProviderUsageService;
  let sql: ReturnType<typeof postgres>;
  let orgId: string;
  let cookie: string;

  const rowsFor = (resourceId: string) => sql<Array<{
    unit: string; quantity: string; account_kind: string; credential_id: string | null;
    provider_key: string; resource_kind: string;
  }>>`
    SELECT unit, quantity, account_kind, credential_id, provider_key, resource_kind
      FROM provider_usage_events WHERE resource_id = ${resourceId}
  `;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    usage = app.get(ProviderUsageService);
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });

    const owner = await signup(app, "usage-owner@example.com", "Usage Org");
    cookie = owner.cookie;
    const [org] = await sql<{ id: string }[]>`SELECT id FROM organizations LIMIT 1`;
    orgId = org!.id;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("counts a unit of work once, however many times it is reported", async () => {
    // The failure this prevents costs a customer money. Every producer of these rows retries:
    // a job that embedded successfully and then failed before committing runs again and
    // re-reports the same work.
    const resourceId = `file_dup${Date.now()}`;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await usage.record({
        orgId, providerKey: "openai", unit: "tokens", quantity: 1_000,
        account: { kind: "platform" }, resourceKind: "file_ingestion", resourceId,
      });
    }

    const rows = await rowsFor(resourceId);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.quantity)).toBe(1_000);
  });

  it("counts the same work separately for each unit it is measured in", async () => {
    // Idempotency is per (unit of work, unit measured), not per unit of work. A Call records
    // seconds and requests; collapsing those to one row would lose one of them.
    const resourceId = `call_units${Date.now()}`;
    await usage.record({
      orgId, providerKey: "deepgram", unit: "seconds", quantity: 42.5,
      account: { kind: "platform" }, resourceKind: "call", resourceId,
    });
    await usage.record({
      orgId, providerKey: "deepgram", unit: "requests", quantity: 3,
      account: { kind: "platform" }, resourceKind: "call", resourceId,
    });

    const rows = await rowsFor(resourceId);
    expect(rows).toHaveLength(2);
    // Fractional seconds survive exactly. Float accumulation would make a month's total
    // depend on the order rows happened to be summed in.
    expect(rows.find((r) => r.unit === "seconds")!.quantity).toBe("42.500000");
  });

  it("lets every provider on one unit of work bill for it", async () => {
    // A Call runs a model, a voice and a transcriber, and each charges for the SAME duration.
    // A dedupe key without the provider would keep whichever reported first and silently drop
    // the rest -- an under-billing with no symptom.
    const resourceId = `call_multi${Date.now()}`;
    for (const providerKey of ["openai", "deepgram", "elevenlabs"]) {
      await usage.record({
        orgId, providerKey, unit: "seconds", quantity: 61,
        account: { kind: "platform" }, resourceKind: "call", resourceId,
      });
    }

    const rows = await rowsFor(resourceId);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.provider_key)))
      .toEqual(new Set(["openai", "deepgram", "elevenlabs"]));

    // Still once each: replaying one provider's report does not add a second row for it.
    await usage.record({
      orgId, providerKey: "openai", unit: "seconds", quantity: 61,
      account: { kind: "platform" }, resourceKind: "call", resourceId,
    });
    expect(await rowsFor(resourceId)).toHaveLength(3);
  });

  it("keeps the record after the credential that paid is revoked", async () => {
    // An accounting row that vanishes when a customer rotates a key cannot be reconciled
    // against a provider invoice, which is why credential_id is deliberately not a foreign key.
    const credentialId = `cred_gone${Date.now()}`;
    const resourceId = `file_gone${Date.now()}`;
    await usage.record({
      orgId, providerKey: "openai", unit: "tokens", quantity: 500,
      account: { kind: "organization", credentialId },
      resourceKind: "file_ingestion", resourceId,
    });

    // The credential never existed in `organization_credentials`; if this were a foreign key
    // the insert above would already have failed.
    const rows = await rowsFor(resourceId);
    expect(rows[0]!.account_kind).toBe("organization");
    expect(rows[0]!.credential_id).toBe(credentialId);
  });

  it("refuses a shape that would make a cost unattributable", async () => {
    // An organization row with no credential names no payer. The database refuses it rather
    // than storing a cost nobody can be billed for.
    await expect(sql`
      INSERT INTO provider_usage_events (id, org_id, provider_key, unit, quantity, account_kind, resource_kind, resource_id)
      VALUES (${`usage_bad${Date.now()}`}, ${orgId}, 'openai', 'tokens', 1, 'organization', 'call', ${`call_${Date.now()}`})
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("refuses negative consumption", async () => {
    // Permitting it would let one bad write silently cancel real usage out of a quota total.
    await expect(sql`
      INSERT INTO provider_usage_events (id, org_id, provider_key, unit, quantity, account_kind, resource_kind, resource_id)
      VALUES (${`usage_neg${Date.now()}`}, ${orgId}, 'openai', 'tokens', -1, 'platform', 'call', ${`call_${Date.now()}`})
    `).rejects.toMatchObject({ code: "23514" });

    await expect(usage.record({
      orgId, providerKey: "openai", unit: "tokens", quantity: -5,
      account: { kind: "platform" }, resourceKind: "call", resourceId: `call_${Date.now()}`,
    })).rejects.toThrow(/Refusing to record/);
  });

  it("cannot be edited after the fact", async () => {
    // A correction is a new row. An accounting record that can be rewritten is not evidence.
    const resourceId = `call_immutable${Date.now()}`;
    await usage.record({
      orgId, providerKey: "openai", unit: "tokens", quantity: 10,
      account: { kind: "platform" }, resourceKind: "call", resourceId,
    });
    await expect(
      sql`UPDATE provider_usage_events SET quantity = 999 WHERE resource_id = ${resourceId}`,
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("records what an ingestion actually consumed, attributed to the account that ran it", async () => {
    // The real path. This deployment's provider reports no tokens, so the honest unit is
    // requests -- recording zero tokens would make real work look free to every quota and
    // reconciliation that reads the total.
    const file = await uploadFile(app, cookie, "policy.md",
      "Refunds are issued within thirty days of purchase and returned to the original method.");
    const consumer = app.get(FileIngestionConsumer);
    for (let round = 0; round < 6; round += 1) await consumer.runOnce("test-worker");

    const [row] = await sql<{ status: string }[]>`SELECT status FROM files WHERE id = ${file.id}`;
    expect(row!.status).toBe("ready");

    const recorded = await rowsFor(file.id);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.resource_kind).toBe("file_ingestion");
    expect(recorded[0]!.unit).toBe("requests");
    expect(Number(recorded[0]!.quantity)).toBeGreaterThan(0);
    // No account, positively stated: this provider hashes locally and bills nobody.
    expect(recorded[0]!.account_kind).toBe("none");
    expect(recorded[0]!.credential_id).toBeNull();
  });

  it("records a query as its own unit of work", async () => {
    const file = await uploadFile(app, cookie, "shipping.md",
      "Standard delivery arrives in three to five business days.");
    const consumer = app.get(FileIngestionConsumer);
    for (let round = 0; round < 6; round += 1) await consumer.runOnce("test-worker");

    const before = await sql<{ n: string }[]>`
      SELECT count(*)::text AS n FROM provider_usage_events
       WHERE org_id = ${orgId} AND resource_kind = 'kb_query'
    `;
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/knowledge-base/query", headers: { cookie },
      payload: { fileIds: [file.id], query: "how fast is delivery", topK: 3 },
    });
    expect(response.statusCode).toBe(200);
    expect(json<any>(response).results.length).toBeGreaterThan(0);

    const after = await sql<{ n: string }[]>`
      SELECT count(*)::text AS n FROM provider_usage_events
       WHERE org_id = ${orgId} AND resource_kind = 'kb_query'
    `;
    // Two identical searches are two searches. Collapsing them would under-count the thing an
    // organization does most often.
    expect(Number(after[0]!.n)).toBe(Number(before[0]!.n) + 1);
  });

  it("bills a Call's duration to every account it was admitted against", async () => {
    // The frozen resolution is what the Call authenticated with. Attribution reads THAT, not
    // current configuration -- a credential added after a Call started did not pay for it.
    const callId = `call_dur${Date.now()}`;
    await sql`
      INSERT INTO calls (id, org_id, type, status, assistant_id)
      SELECT ${callId}, ${orgId}, 'webCall', 'queued', id FROM assistants WHERE org_id = ${orgId} LIMIT 1
    `;
    const admitted = [
      { providerKey: "openai", source: "platform", platformAccount: "openai" },
      { providerKey: "deepgram", source: "platform", platformAccount: "deepgram" },
    ];

    // Recorded the way the terminal transition records it: one row per admitted account,
    // same duration, each provider charging for the same wall clock.
    for (const account of admitted) {
      await usage.record({
        orgId, providerKey: account.providerKey, unit: "seconds", quantity: 12.25,
        account: { kind: "platform" }, resourceKind: "call", resourceId: callId,
      });
    }

    const rows = await rowsFor(callId);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.quantity === "12.250000")).toBe(true);
    expect(new Set(rows.map((r) => r.provider_key))).toEqual(new Set(["openai", "deepgram"]));
  });

  it("totals a window without drifting from the rows it summarises", async () => {
    const isolated = `org_win${Date.now()}`;
    await sql`INSERT INTO organizations (id, name, slug) VALUES (${isolated}, 'Window', ${isolated})`;
    for (const [index, quantity] of [10.5, 20.25, 30].entries()) {
      await usage.record({
        orgId: isolated, providerKey: "openai", unit: "tokens", quantity,
        account: { kind: "platform" }, resourceKind: "call", resourceId: `call_w${index}${Date.now()}`,
      });
    }

    const total = await usage.consumedSince(
      isolated, "openai", "tokens", new Date(Date.now() - 60_000),
    );
    expect(total).toBe(60.75);

    // A window that starts after the work sees none of it.
    const future = await usage.consumedSince(
      isolated, "openai", "tokens", new Date(Date.now() + 60_000),
    );
    expect(future).toBe(0);
  });

  describe("the maintained counter a quota reads", () => {
    const counterFor = (organization: string, unit: string, windowKind: string) => sql<Array<{ quantity: string }>>`
      SELECT quantity::text AS quantity FROM provider_usage_counters
       WHERE org_id = ${organization} AND provider_key = 'openai' AND unit = ${unit}
         AND window_kind = ${windowKind}
         AND window_start = date_trunc(${windowKind}, now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
    `;

    it("agrees with the events it summarises", async () => {
      // The counter is an index over the events, not a second source of truth. If the two can
      // disagree, the faster one is the one a quota reads -- and it would be wrong.
      const [org] = await sql<{ id: string }[]>`
        INSERT INTO organizations (id, name, slug)
        VALUES (${`org_ctr${Date.now()}`}, 'Counter', ${`ctr${Date.now()}`}) RETURNING id
      `;
      for (const quantity of [10, 25.5, 4.25]) {
        await usage.record({
          orgId: org!.id, providerKey: "openai", unit: "tokens", quantity,
          account: { kind: "platform" }, resourceKind: "call",
          resourceId: `call_c${Math.random().toString(36).slice(2, 10)}`,
        });
      }

      const [summed] = await sql<Array<{ total: string }>>`
        SELECT COALESCE(SUM(quantity), 0)::text AS total FROM provider_usage_events
         WHERE org_id = ${org!.id} AND provider_key = 'openai' AND unit = 'tokens'
      `;
      const [monthly] = await counterFor(org!.id, "tokens", "month");
      expect(Number(monthly!.quantity)).toBe(Number(summed!.total));
      expect(Number(monthly!.quantity)).toBe(39.75);

      // Both windows, because a quota may be configured on either.
      const [daily] = await counterFor(org!.id, "tokens", "day");
      expect(Number(daily!.quantity)).toBe(39.75);
    });

    it("does not move when a retry inserts nothing", async () => {
      // The failure this prevents is a quota refusing a customer who never used that much. The
      // event insert is deduplicated, so a retry writes no row -- and must increment no counter.
      const [org] = await sql<{ id: string }[]>`
        INSERT INTO organizations (id, name, slug)
        VALUES (${`org_rty${Date.now()}`}, 'Retry', ${`rty${Date.now()}`}) RETURNING id
      `;
      const resourceId = `file_rty${Date.now()}`;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        await usage.record({
          orgId: org!.id, providerKey: "openai", unit: "tokens", quantity: 100,
          account: { kind: "platform" }, resourceKind: "file_ingestion", resourceId,
        });
      }

      const [monthly] = await counterFor(org!.id, "tokens", "month");
      // One hundred, not four hundred.
      expect(Number(monthly!.quantity)).toBe(100);
    });

    it("commits with the work it counts, or not at all", async () => {
      // Inside a caller's transaction, the event and the counter must both survive a rollback
      // or neither. A counter that outlived a rolled-back Call would charge a quota for work
      // that never happened.
      const [org] = await sql<{ id: string }[]>`
        INSERT INTO organizations (id, name, slug)
        VALUES (${`org_rb${Date.now()}`}, 'Rollback', ${`rb${Date.now()}`}) RETURNING id
      `;
      await expect(app.get(Database).db.transaction(async (tx) => {
        await usage.record({
          orgId: org!.id, providerKey: "openai", unit: "tokens", quantity: 500,
          account: { kind: "platform" }, resourceKind: "call", resourceId: `call_rb${Date.now()}`,
        }, tx);
        throw new Error("the work failed after recording");
      })).rejects.toThrow();

      const counters = await counterFor(org!.id, "tokens", "month");
      expect(counters).toHaveLength(0);
      const [events] = await sql<Array<{ n: string }>>`
        SELECT count(*)::text AS n FROM provider_usage_events WHERE org_id = ${org!.id}
      `;
      expect(events!.n).toBe("0");
    });
  });
});
