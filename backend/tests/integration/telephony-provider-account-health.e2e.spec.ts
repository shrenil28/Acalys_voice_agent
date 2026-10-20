import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";

const VONAGE = { apiKey: "a1b2c3d4", apiSecret: "Vonage-api-secret-fixture", signatureSecret: "vonage-signature-secret-fixture-0123" };
const TRUNK = { domain: "acme-voice", region: "us", username: "acme.trunk", password: "Vonage-Trunk-Passw0rd-1234" };

describe.sequential("Telephony provider account health and rotation", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let cookie: string;
  let otherCookie: string;
  let orgId: string;
  let vonageId: string;
  let emptyId: string;
  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const call = (method: string, url: string, payload?: unknown, as = cookie) =>
    inject({ method, url, headers: { cookie: as }, ...(payload === undefined ? {} : { payload }) });

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    const owner = await signup(app, "health-a@example.test", "Health A");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    otherCookie = (await signup(app, "health-b@example.test", "Health B")).cookie;

    const created = await call("POST", "/dashboard/v1/telephony/provider-accounts", { provider: "vonage", name: "Vonage", credentials: VONAGE });
    expect(created.statusCode, created.body).toBe(201);
    vonageId = created.json().id;
    const empty = await call("POST", "/dashboard/v1/telephony/provider-accounts", { provider: "vonage", name: "Vonage empty", credentials: VONAGE });
    emptyId = empty.json().id;

    await sql`
      INSERT INTO livekit_sip_bindings (
        id, org_id, project_source, project_credential_id, project_server_url, sip_endpoint_host, sip_username,
        sip_password_ciphertext, sip_password_iv, sip_password_tag, sip_password_key_version, desired_revision,
        remote_inbound_trunk_id, remote_dispatch_rule_id, observed_revision, secret_generation, remote_secret_generation, status
      ) VALUES ('lksip_health', NULL, 'platform', NULL, 'wss://platform.livekit.cloud', 'acme.sip.livekit.cloud', 'acalys-health-fixture',
                'c', 'i', 't', 1, 'r', 'ST_1', 'SDR_1', 'r', 1, 1, 'ready')`;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id, telephony_sip_binding_id, carrier_provisioning_status, carrier_desired_revision, carrier_observed_revision)
      VALUES ('pn_h1', ${orgId}, 'vonage', '+918012345601', 'a', 'requires_setup', ${vonageId}, 'lksip_health', 'ready', 'r', 'r'),
             ('pn_h2', ${orgId}, 'vonage', '+918012345602', 'b', 'requires_setup', ${vonageId}, 'lksip_health', 'ready', 'r', 'r'),
             ('pn_h3', ${orgId}, 'vonage', '+918012345603', 'c', 'requires_setup', ${vonageId}, 'lksip_health', 'requires_setup', NULL, NULL),
             ('pn_h4', ${orgId}, 'vonage', '+918012345604', 'd', 'requires_setup', ${vonageId}, NULL, 'failed', NULL, NULL)`;
    await sql`
      INSERT INTO livekit_sip_ip_trunks (id, sip_binding_id, trust_key, desired_revision, status, failure_code)
      VALUES ('lksipip_h', 'lksip_health', 'carrier:vonage', 'r', 'degraded', 'drift:trunk_allowed_addresses')`;
    await sql`
      INSERT INTO telephony_carrier_applications (id, org_id, provider_key, telephony_provider_account_id, desired_revision, observed_revision, status, remote_application_id, failure_code)
      VALUES ('tcapp_h', ${orgId}, 'vonage', ${vonageId}, 'r1', 'r1', 'degraded', '0f8f5c4a-1111-4222-8333-444455556666', 'drift:fallback_url')`;
    await sql`
      INSERT INTO telephony_outbound_trunk_bindings (
        id, org_id, provider_key, telephony_provider_account_id, project_source, project_server_url, carrier_domain_name,
        sip_password_ciphertext, sip_password_iv, sip_password_tag, sip_password_key_version, desired_revision, status, failure_code
      ) VALUES ('lkout_h', ${orgId}, 'vonage', ${vonageId}, 'platform', 'wss://platform.livekit.cloud', 'customer-vonage',
                'c', 'i', 't', 1, 'r', 'failed', 'vonage_sip_trunk_required')`;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("reports each account's numbers, application, outbound trunk and inbound trunk from Acalys' own records", async () => {
    const response = await call("GET", "/dashboard/v1/telephony/provider-accounts/health");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toContain("no-store");
    const byId = new Map(response.json().items.map((item: any) => [item.accountId, item]));
    expect(byId.get(vonageId)).toEqual({
      accountId: vonageId, provider: "vonage",
      numbers: { total: 4, ready: 2, pending: 0, requiresSetup: 1, failed: 1, notProvisioned: 0 },
      application: { status: "degraded", failureCode: "drift:fallback_url" },
      outbound: { status: "failed", failureCode: "vonage_sip_trunk_required" },
      inboundTrunk: { status: "degraded" },
      outboundTrunkDeclared: false,
    });
    // An account with nothing behind it yet is present, and empty.
    expect(byId.get(emptyId)).toEqual({
      accountId: emptyId, provider: "vonage",
      numbers: { total: 0, ready: 0, pending: 0, requiresSetup: 0, failed: 0, notProvisioned: 0 },
      application: null, outbound: null, inboundTrunk: null, outboundTrunkDeclared: false,
    });
    // No secret, address or carrier identifier rides along.
    expect(response.body).not.toContain("0f8f5c4a");
    expect(response.body).not.toContain(VONAGE.apiSecret);
    expect(response.body).not.toContain("acme.sip.livekit.cloud");
  });

  it("is scoped to the organization and answers an unauthenticated caller with nothing", async () => {
    expect((await call("GET", "/dashboard/v1/telephony/provider-accounts/health", undefined, otherCookie)).json()).toEqual({ items: [] });
    expect((await inject({ method: "GET", url: "/dashboard/v1/telephony/provider-accounts/health" })).statusCode).toBe(401);
  });

  it("is not mistaken for an account id", async () => {
    expect((await call("GET", "/dashboard/v1/telephony/provider-accounts/health")).json()).toHaveProperty("items");
    expect((await call("GET", "/dashboard/v1/telephony/provider-accounts/health_nope")).statusCode).toBe(404);
  });

  it("asks a live outbound binding to converge when the account's credentials are rotated", async () => {
    const before = (await sql`SELECT count(*)::int AS n FROM durable_jobs WHERE payload->>'bindingId' = 'lkout_h'`)[0]!.n as number;
    const rotated = await call("POST", `/dashboard/v1/telephony/provider-accounts/${vonageId}/rotate`, {
      provider: "vonage", credentials: { ...VONAGE, sipTrunk: TRUNK },
    });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.body).not.toContain(TRUNK.password);
    const jobs = await sql`SELECT kind FROM durable_jobs WHERE payload->>'bindingId' = 'lkout_h'`;
    expect(jobs.length).toBe(before + 1);
    // The health now says the trunk is declared, without returning any of it.
    const declared = await call("GET", "/dashboard/v1/telephony/provider-accounts/health");
    expect(declared.json().items.find((item: any) => item.accountId === vonageId).outboundTrunkDeclared).toBe(true);
    expect(declared.body).not.toContain(TRUNK.password);
    expect(declared.body).not.toContain(TRUNK.domain);
    // An account with no binding schedules nothing.
    const other = await sql`SELECT count(*)::int AS n FROM durable_jobs`;
    await call("POST", `/dashboard/v1/telephony/provider-accounts/${emptyId}/rotate`, { provider: "vonage", credentials: VONAGE });
    expect((await sql`SELECT count(*)::int AS n FROM durable_jobs`)[0]!.n).toBe(other[0]!.n);
  });
});
