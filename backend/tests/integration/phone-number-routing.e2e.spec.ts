import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";

/** What a customer must configure on their side: the SIP host their PBX dials, Exotel's trunk SID. */
describe.sequential("Phone number SIP routing details", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let cookie: string;
  let orgId: string;
  let otherCookie: string;
  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const get = (url: string, as = cookie) => inject({ method: "GET", url, headers: { cookie: as } });

  async function seedAccount(id: string, provider: string, credentials: unknown): Promise<void> {
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify(credentials), telephonyProviderAccountSecretAad(orgId, id));
    await sql`
      INSERT INTO telephony_provider_accounts (id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version)
      VALUES (${id}, ${orgId}, ${provider}, ${id}, ${id}, ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})`;
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    const owner = await signup(app, "routing-a@example.test", "Routing A");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    otherCookie = (await signup(app, "routing-b@example.test", "Routing B")).cookie;

    await sql`
      INSERT INTO livekit_sip_bindings (
        id, org_id, project_source, project_credential_id, project_server_url, sip_endpoint_host, sip_username,
        sip_password_ciphertext, sip_password_iv, sip_password_tag, sip_password_key_version, desired_revision,
        remote_inbound_trunk_id, remote_dispatch_rule_id, observed_revision, secret_generation, remote_secret_generation, status
      ) VALUES ('lksip_routing', NULL, 'platform', NULL, 'wss://platform.livekit.cloud', 'acme.sip.livekit.cloud', 'acalys-routing-fixture',
                'c', 'i', 't', 1, 'r', 'ST_1', 'SDR_1', 'r', 1, 1, 'ready')`;
    await seedAccount("telacct_rt_pbx", "asterisk", {
      host: "8.8.4.4", port: 5060, transport: "tcp", signallingAddresses: ["203.0.114.10"],
      inboundUsername: "acalys-in", inboundPassword: "Inbound-Passw0rd-1234", outboundUsername: "acalys-out", outboundPassword: "Outbound-Passw0rd-5678",
    });
    await seedAccount("telacct_rt_exotel", "exotel", { accountSid: "acmeindia1", apiKey: "exotel-key-fixture", apiToken: "exotel-token-fixture", region: "mumbai" });
    await seedAccount("telacct_rt_vonage", "vonage", { apiKey: "a1b2c3d4", apiSecret: "Vonage-api-secret-fixture", signatureSecret: "vonage-signature-secret-fixture-0123" });
    await sql`
      INSERT INTO telephony_carrier_applications (id, org_id, provider_key, telephony_provider_account_id, desired_revision, observed_revision, status, remote_application_id)
      VALUES ('tcapp_rt_exotel', ${orgId}, 'exotel', 'telacct_rt_exotel', 'r1', 'r1', 'ready', 'trmumbai123456'),
             ('tcapp_rt_vonage', ${orgId}, 'vonage', 'telacct_rt_vonage', 'r1', 'r1', 'ready', '0f8f5c4a-1111-4222-8333-444455556666')`;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id, telephony_sip_binding_id)
      VALUES ('pn_rt_pbx', ${orgId}, 'asterisk', '+14155550100', 'PBX line', 'requires_setup', 'telacct_rt_pbx', 'lksip_routing'),
             ('pn_rt_exotel', ${orgId}, 'exotel', '+918047115777', 'Exotel line', 'requires_setup', 'telacct_rt_exotel', 'lksip_routing'),
             ('pn_rt_exotel_new', ${orgId}, 'exotel', '+918047115778', 'Exotel, not provisioned', 'requires_setup', 'telacct_rt_exotel', NULL),
             ('pn_rt_vonage', ${orgId}, 'vonage', '+918012345678', 'Vonage line', 'requires_setup', 'telacct_rt_vonage', 'lksip_routing')`;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("shows a PBX number the Acalys SIP host to dial, and no trunk", async () => {
    const response = await get("/dashboard/v1/phone-numbers/pn_rt_pbx");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().telephony.routing).toEqual({ sipHost: "acme.sip.livekit.cloud", trunkSid: null });
  });

  it("shows an Exotel number its trunk SID and host, and nothing for one not yet provisioned", async () => {
    expect((await get("/dashboard/v1/phone-numbers/pn_rt_exotel")).json().telephony.routing)
      .toEqual({ sipHost: "acme.sip.livekit.cloud", trunkSid: "trmumbai123456" });
    // No SIP binding yet: the host is not known, while the account's trunk already is.
    expect((await get("/dashboard/v1/phone-numbers/pn_rt_exotel_new")).json().telephony.routing)
      .toEqual({ sipHost: null, trunkSid: "trmumbai123456" });
  });

  it("asks nothing of a carrier whose numbers Acalys routes itself, and never leaks a Vonage application id", async () => {
    const response = await get("/dashboard/v1/phone-numbers/pn_rt_vonage");
    expect(response.json().telephony.routing).toEqual({ sipHost: null, trunkSid: null });
    expect(response.body).not.toContain("0f8f5c4a");
  });

  it("presents the same details in the list, in one pass, and only to the owning organization", async () => {
    const list = await get("/dashboard/v1/phone-numbers");
    const byId = new Map(list.json().items.map((item: any) => [item.id, item.telephony.routing]));
    expect(byId.get("pn_rt_pbx")).toEqual({ sipHost: "acme.sip.livekit.cloud", trunkSid: null });
    expect(byId.get("pn_rt_exotel")).toEqual({ sipHost: "acme.sip.livekit.cloud", trunkSid: "trmumbai123456" });
    expect(byId.get("pn_rt_vonage")).toEqual({ sipHost: null, trunkSid: null });
    expect((await get("/dashboard/v1/phone-numbers/pn_rt_exotel", otherCookie)).statusCode).toBe(404);
    expect(JSON.stringify((await get("/dashboard/v1/phone-numbers", otherCookie)).json())).not.toContain("trmumbai123456");
  });
});
