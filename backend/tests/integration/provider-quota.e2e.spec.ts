import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { ProviderQuotaService, windowStart } from "../../src/modules/usage/provider-quota.service.js";
import { ProviderUsageService } from "../../src/modules/usage/provider-usage.service.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";
import { json, signup, uploadFile } from "../helpers/files-kb-fixtures.js";

/**
 * A limit an organization cannot exceed.
 *
 * The distinction these assertions defend is between "no row" and "a row saying zero". The
 * first must let everything through, because every organization predating the table has no
 * row and a default limit would be an outage dressed as a feature. The second must stop
 * everything, because that is what suspending an organization looks like.
 */
describe.sequential("organization provider quotas", () => {
  let app: NestFastifyApplication;
  let quotas: ProviderQuotaService;
  let usage: ProviderUsageService;
  let sql: ReturnType<typeof postgres>;
  let orgId: string;
  let cookie: string;

  const setQuota = (
    organization: string, providerKey: string,
    unit: string, window: string, limit: number,
  ) => sql`
    INSERT INTO organization_provider_quotas (org_id, provider_key, unit, window_kind, limit_quantity)
    VALUES (${organization}, ${providerKey}, ${unit}, ${window}, ${limit})
    ON CONFLICT (org_id, provider_key, unit, window_kind)
      DO UPDATE SET limit_quantity = EXCLUDED.limit_quantity
  `;

  const spend = (organization: string, providerKey: string, unit: string, quantity: number) =>
    usage.record({
      orgId: organization, providerKey, unit: unit as "tokens" | "requests" | "seconds",
      quantity, account: { kind: "platform" },
      resourceKind: "call", resourceId: `call_q${Math.random().toString(36).slice(2, 10)}`,
    });

  const newOrg = async (label: string): Promise<string> => {
    const id = `org_${label}${Date.now()}${Math.floor(Math.random() * 1000)}`;
    await sql`INSERT INTO organizations (id, name, slug) VALUES (${id}, ${label}, ${id})`;
    return id;
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    quotas = app.get(ProviderQuotaService);
    usage = app.get(ProviderUsageService);
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });

    const owner = await signup(app, "quota-owner@example.com", "Quota Org");
    cookie = owner.cookie;
    const [org] = await sql<{ id: string }[]>`SELECT id FROM organizations LIMIT 1`;
    orgId = org!.id;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("lets an organization with no quota row through, whatever it has used", async () => {
    // The compatibility path, and the one that would be an outage if it were wrong. Every
    // organization predating this table has no row.
    const org = await newOrg("nolimit");
    await spend(org, "openai", "tokens", 10_000_000);
    await expect(quotas.assertWithinQuota(org, "openai")).resolves.toBeUndefined();
  });

  it("treats a zero limit as a real limit, not as unlimited", async () => {
    // "No row" and "a row saying zero" are different states. Zero stops the organization
    // entirely, which is what suspending one looks like.
    const org = await newOrg("zero");
    await setQuota(org, "openai", "tokens", "month", 0);
    await expect(quotas.assertWithinQuota(org, "openai")).rejects.toMatchObject({
      code: "ORGANIZATION_QUOTA_EXHAUSTED",
    });
  });

  it("refuses once the allowance is spent, and not before", async () => {
    const org = await newOrg("spend");
    await setQuota(org, "openai", "tokens", "month", 100);

    await spend(org, "openai", "tokens", 99);
    // Still under. Refusing here would cost a customer the last unit they paid for.
    await expect(quotas.assertWithinQuota(org, "openai")).resolves.toBeUndefined();

    await spend(org, "openai", "tokens", 1);
    // Exactly at the limit is exhausted: the allowance is what may be used, not what may be
    // exceeded by one.
    await expect(quotas.assertWithinQuota(org, "openai")).rejects.toMatchObject({
      code: "ORGANIZATION_QUOTA_EXHAUSTED",
    });
  });

  it("limits each provider separately", async () => {
    // A limit on one provider must not stop work on another; they are different accounts and
    // usually different costs.
    const org = await newOrg("perprovider");
    await setQuota(org, "openai", "tokens", "month", 10);
    await spend(org, "openai", "tokens", 10);

    await expect(quotas.assertWithinQuota(org, "openai")).rejects.toMatchObject({
      code: "ORGANIZATION_QUOTA_EXHAUSTED",
    });
    await expect(quotas.assertWithinQuota(org, "deepgram")).resolves.toBeUndefined();
  });

  it("refuses when ANY configured unit is exhausted", async () => {
    // Limits on tokens and on requests are both ceilings. Passing one does not buy past the
    // other, and checking only the first configured would make the second decorative.
    const org = await newOrg("units");
    await setQuota(org, "openai", "tokens", "month", 1_000_000);
    await setQuota(org, "openai", "requests", "month", 5);
    await spend(org, "openai", "requests", 5);

    await expect(quotas.assertWithinQuota(org, "openai")).rejects.toMatchObject({
      code: "ORGANIZATION_QUOTA_EXHAUSTED",
      details: { unit: "requests" },
    });
  });

  it("tells the caller what it may plan against", async () => {
    // Withholding the numbers would make the limit impossible to plan against. Nothing here is
    // secret: it is the organization's own consumption and its own configured ceiling.
    const org = await newOrg("detail");
    await setQuota(org, "openai", "tokens", "day", 50);
    await spend(org, "openai", "tokens", 50);

    await expect(quotas.assertWithinQuota(org, "openai")).rejects.toMatchObject({
      statusCode: 429,
      details: { providerKey: "openai", unit: "tokens", window: "day", limit: 50, consumed: 50 },
    });
  });

  it("counts only the window in force", async () => {
    // A daily limit must not be exhausted by yesterday's work, and a monthly one must not be
    // exhausted by last month's. Getting this wrong is not a crash -- it is a customer
    // refused for spending they already paid for.
    const org = await newOrg("window");
    await setQuota(org, "openai", "tokens", "day", 100);

    const yesterday = new Date(Date.now() - 36 * 60 * 60 * 1000);
    await sql`
      INSERT INTO provider_usage_events (id, org_id, provider_key, unit, quantity, account_kind, resource_kind, resource_id, occurred_at)
      VALUES (${`usage_old${Date.now()}`}, ${org}, 'openai', 'tokens', 500, 'platform', 'call', ${`call_old${Date.now()}`}, ${yesterday.toISOString()})
    `;
    await expect(quotas.assertWithinQuota(org, "openai")).resolves.toBeUndefined();

    await spend(org, "openai", "tokens", 100);
    await expect(quotas.assertWithinQuota(org, "openai")).rejects.toMatchObject({
      code: "ORGANIZATION_QUOTA_EXHAUSTED",
    });
  });

  it("anchors windows to the UTC calendar", () => {
    // An off-by-one here silently widens or narrows every limit on the deployment, so the
    // boundary is asserted directly rather than inferred from behaviour above.
    const at = new Date("2026-03-17T04:31:22.500Z");
    expect(windowStart("day", at).toISOString()).toBe("2026-03-17T00:00:00.000Z");
    expect(windowStart("month", at).toISOString()).toBe("2026-03-01T00:00:00.000Z");

    // The first instant of a window belongs to it, not to the one before.
    const midnight = new Date("2026-03-17T00:00:00.000Z");
    expect(windowStart("day", midnight).toISOString()).toBe("2026-03-17T00:00:00.000Z");
  });

  it("refuses the database shape that would make a limit meaningless", async () => {
    const org = await newOrg("shape");
    // A negative limit would refuse everything while reading as a number somebody meant.
    await expect(setQuota(org, "openai", "tokens", "month", -1))
      .rejects.toMatchObject({ code: "23514" });
    // A window nothing computes cannot be enforced.
    await expect(sql`
      INSERT INTO organization_provider_quotas (org_id, provider_key, unit, window_kind, limit_quantity)
      VALUES (${org}, 'openai', 'tokens', 'fortnight', 10)
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("stops real ingestion and real retrieval, not just the checker", async () => {
    // The paths, not the predicate. A quota that resolves correctly but is never consulted
    // would pass every test above and stop nothing.
    const provider = "deterministic";
    await setQuota(orgId, provider, "requests", "month", 0);

    const file = await uploadFile(app, cookie, "blocked.md", "Content that must not be embedded.");
    const consumer = app.get(FileIngestionConsumer);
    for (let round = 0; round < 6; round += 1) await consumer.runOnce("test-worker");

    const [row] = await sql<{ status: string; error_code: string }[]>`
      SELECT status, error_code FROM files WHERE id = ${file.id}
    `;
    // Refused rather than embedded. The file did not reach ready.
    expect(row!.status).not.toBe("ready");

    const queried = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/knowledge-base/query", headers: { cookie },
      payload: { fileIds: [file.id], query: "anything", topK: 3 },
    });
    expect(queried.statusCode).toBe(429);
    expect(json<any>(queried).error?.code).toBe("ORGANIZATION_QUOTA_EXHAUSTED");

    await sql`DELETE FROM organization_provider_quotas WHERE org_id = ${orgId}`;
  });
});
