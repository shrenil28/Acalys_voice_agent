import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { FakeSip } from "../helpers/fake-livekit-sip.js";
import { FakeExotel } from "../helpers/fake-exotel.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { CarrierNumberProvisioningService } from "../../src/modules/telephony/carrier-number-provisioning.service.js";
import { CarrierApplicationService } from "../../src/modules/telephony/carrier-application/carrier-application.service.js";
import { LiveKitSipAdminFactory } from "../../src/modules/telephony/livekit-sip-admin.factory.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
import { ownsSipObject } from "../../src/modules/telephony/livekit-sip-spec.js";
import { TelephonyProvisioningService } from "../../src/modules/telephony/telephony-provisioning.service.js";
import { ExotelApplicationAdapter, exotelTrunkName } from "../../src/modules/telephony/providers/exotel/exotel-application.adapter.js";
import { ExotelNumberAdminAdapter } from "../../src/modules/telephony/providers/exotel/exotel-number-admin.adapter.js";
import { exotelCredentials } from "../../src/modules/telephony/providers/telephony-provider-specs.js";

const ACCOUNT = { accountSid: "acmeindia1", apiKey: "exotel-key-fixture", apiToken: "exotel-token-fixture", region: "mumbai" };

describe.sequential("Exotel numbers: an owned trunk to LiveKit, trunk-first", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let telephony: TelephonyProvisioningService;
  let applications: CarrierApplicationService;
  let orgId: string;
  let bindingId: string;
  let sipHost: string;
  let previousBase: string | undefined;
  const exotel = new FakeExotel(ACCOUNT.accountSid, ACCOUNT.apiKey, ACCOUNT.apiToken);
  const sip = new FakeSip();
  const accountId = "telacct_exotel_numbers";
  const number = "+918047115777";

  const numberRow = async () => (await sql<Array<Record<string, any>>>`SELECT * FROM phone_numbers WHERE id = 'pn_exotel_1'`)[0]!;
  const applicationRow = async () =>
    (await sql<Array<Record<string, any>>>`SELECT * FROM telephony_carrier_applications WHERE telephony_provider_account_id = ${accountId}`)[0];

  beforeAll(async () => {
    previousBase = process.env.TELEPHONY_PUBLIC_BASE_URL;
    process.env.TELEPHONY_PUBLIC_BASE_URL = "https://acalys.example";
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    telephony = app.get(TelephonyProvisioningService);
    applications = app.get(CarrierApplicationService);
    (app.get(LiveKitSipAdminFactory) as unknown as Record<string, unknown>).forBinding = async () => sip;
    // The REAL Exotel adapters, over Exotel's API served from memory.
    applications.applications = ({ credentials }) => new ExotelApplicationAdapter(exotelCredentials(credentials), { fetch: exotel.fetch });
    app.get(CarrierNumberProvisioningService).applicationNumbers = ({ credentials }) =>
      new ExotelNumberAdminAdapter(exotelCredentials(credentials), { fetch: exotel.fetch });

    const owner = await signup(app, "exotel-numbers@example.test", "Exotel Numbers");
    orgId = owner.body.organization.id;
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify(ACCOUNT), telephonyProviderAccountSecretAad(orgId, accountId));
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'exotel', 'Exotel', 'exotel', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_exotel_1', ${orgId}, 'exotel', ${number}, 'Exotel line', 'requires_setup', ${accountId})
    `;
    exotel.addExophone(number);
  });

  afterAll(async () => {
    if (previousBase === undefined) delete process.env.TELEPHONY_PUBLIC_BASE_URL;
    else process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase;
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("builds the SIP half first: the binding, then a trunk-first address trunk for Exotel's signalling IPs", async () => {
    expect(await telephony.provisionNumber(orgId, "pn_exotel_1")).toMatchObject({
      sip: "ready", carrier: "pending", code: "carrier_application_pending", ready: false,
    });
    const [binding] = await sql<Array<Record<string, any>>>`SELECT * FROM livekit_sip_bindings WHERE retired_at IS NULL`;
    bindingId = binding!.id;
    sipHost = binding!.sip_endpoint_host;
    const [ipTrunk] = await sql<Array<Record<string, any>>>`
      SELECT * FROM livekit_sip_ip_trunks WHERE sip_binding_id = ${bindingId} AND trust_key = 'carrier:exotel'`;
    expect(ipTrunk).toMatchObject({ status: "ready" });
    const rule = sip.rules.find((entry) => ownsSipObject(entry.metadata, ipTrunk!.id))!;
    expect(rule).toMatchObject({ roomPrefix: "acalys-tf-", randomize: true, hidePhoneNumber: false });
    // Nothing was asked of Exotel before the SIP half was ready.
    expect(exotel.log).toEqual([]);
  });

  it("creates the owned trunk pointing at the organization's LiveKit SIP host, then maps the ExoPhone to it in pstn mode", async () => {
    const application = (await applicationRow())!;
    expect(await applications.apply(application.id)).toMatchObject({ kind: "ready" });
    const trunkSid = (await applicationRow())!.remote_application_id as string;
    expect(exotel.trunks.get(trunkSid)).toMatchObject({ trunk_name: exotelTrunkName({ name: `acalys-${application.id}`, eventsUrl: "" }) });
    expect(exotel.destinations.get(trunkSid)!.map((entry) => entry.destination)).toEqual([`${sipHost}:5060;transport=tcp`]);

    expect(await telephony.provisionNumber(orgId, "pn_exotel_1")).toMatchObject({ sip: "ready", carrier: "ready", ready: true });
    expect(exotel.mappings.get(number)).toMatchObject({ trunk_sid: trunkSid, mode: "pstn" });
    expect(await numberRow()).toMatchObject({ carrier_provisioning_status: "ready", carrier_owned_connection_id: trunkSid });
  });

  it("is idempotent: a converged pass writes nothing to Exotel or LiveKit", async () => {
    exotel.log.length = 0;
    sip.log.length = 0;
    const application = (await applicationRow())!;
    expect(await applications.apply(application.id)).toMatchObject({ kind: "ready" });
    expect(await telephony.provisionNumber(orgId, "pn_exotel_1")).toMatchObject({ ready: true });
    expect(exotel.log).toEqual([]);
    expect(sip.log).toEqual([]);
  });

  it("repairs a trunk whose destination was changed at Exotel, and a number moved to another trunk", async () => {
    const application = (await applicationRow())!;
    const trunkSid = application.remote_application_id as string;
    exotel.destinations.set(trunkSid, [{ id: "9", destination: "elsewhere.example:5060;transport=tcp" }]);
    expect(await applications.apply(application.id)).toMatchObject({ kind: "ready" });
    expect(exotel.destinations.get(trunkSid)!.map((entry) => entry.destination)).toEqual([`${sipHost}:5060;transport=tcp`]);

    exotel.trunks.set("trtheirs", { trunk_sid: "trtheirs", trunk_name: "their_pbx", status: "active", domain_name: "x" });
    exotel.mappings.set(number, { id: "55", trunk_sid: "trtheirs", mode: "flow" });
    expect(await telephony.provisionNumber(orgId, "pn_exotel_1")).toMatchObject({ ready: true });
    expect(exotel.mappings.get(number)).toMatchObject({ trunk_sid: trunkSid, mode: "pstn" });
  });

  it("refuses a number that is not one of the account's ExoPhones, and leaves Exotel untouched", async () => {
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_exotel_foreign', ${orgId}, 'exotel', '+918047119999', 'Not ours', 'requires_setup', ${accountId})
    `;
    exotel.log.length = 0;
    expect(await telephony.provisionNumber(orgId, "pn_exotel_foreign")).toMatchObject({ carrier: "failed", code: "carrier_number_absent", ready: false });
    expect(exotel.log).toEqual([]);
  });

  it("releases a deleted number from Acalys' trunk, and deletes the trunk when the account's application is torn down", async () => {
    const application = (await applicationRow())!;
    const trunkSid = application.remote_application_id as string;
    await sql`UPDATE phone_numbers SET deleted_at = now(), deletion_requested_at = now(), revision = revision + 1
              WHERE id = 'pn_exotel_1'`;
    expect(await app.get(CarrierNumberProvisioningService).release(orgId, "pn_exotel_1")).toMatchObject({ kind: "released" });
    expect(exotel.mappings.has(number)).toBe(false);

    await applications.requestDeprovision(application.id);
    expect(await applications.apply(application.id)).toMatchObject({ kind: "deleted" });
    expect(exotel.trunks.has(trunkSid)).toBe(false);
  });
});
