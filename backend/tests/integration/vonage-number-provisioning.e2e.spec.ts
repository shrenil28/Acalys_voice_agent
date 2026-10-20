import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { FakeSip } from "../helpers/fake-livekit-sip.js";
import { FakeVonage } from "../helpers/fake-vonage.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { CarrierApplicationService } from "../../src/modules/telephony/carrier-application/carrier-application.service.js";
import { LiveKitSipAdminFactory } from "../../src/modules/telephony/livekit-sip-admin.factory.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
import { LiveKitSipIpTrunkService } from "../../src/modules/telephony/livekit-sip-ip-trunk.service.js";
import { ownsSipObject } from "../../src/modules/telephony/livekit-sip-spec.js";
import { TelephonyProvisioningService } from "../../src/modules/telephony/telephony-provisioning.service.js";
import { telephonyProviderSpec } from "../../src/modules/telephony/providers/telephony-provider-specs.js";

const API_KEY = "a1b2c3d4";
const API_SECRET = "Vonage-api-secret-fixture";
const SIGNATURE_SECRET = "vonage-signature-secret-fixture-0123";

/** The real Vonage adapters over an in-memory Vonage account, with LiveKit's SIP admin faked. */
describe.sequential("Vonage number provisioning", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let telephony: TelephonyProvisioningService;
  let applications: CarrierApplicationService;
  let sip: FakeSip;
  let orgId: string;
  let previousBase: string | undefined;
  const realFetch = globalThis.fetch;
  const vonage = new FakeVonage(API_KEY, API_SECRET, realFetch);
  const accountId = "telacct_vonage_numbers";
  const bindingId = "lksip_vonage_numbers";
  const number = "+918012345678";

  const numberRow = async (id: string) => (await sql<Array<Record<string, any>>>`SELECT * FROM phone_numbers WHERE id = ${id}`)[0]!;

  beforeAll(async () => {
    previousBase = process.env.TELEPHONY_PUBLIC_BASE_URL;
    process.env.TELEPHONY_PUBLIC_BASE_URL = "https://acalys.example";
    vi.stubGlobal("fetch", vonage.fetch);
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    telephony = app.get(TelephonyProvisioningService);
    applications = app.get(CarrierApplicationService);
    const owner = await signup(app, "vonage-numbers@example.test", "Vonage Numbers");
    orgId = owner.body.organization.id;
    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ apiKey: API_KEY, apiSecret: API_SECRET, signatureSecret: SIGNATURE_SECRET }),
      telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name,
        secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'vonage', 'Vonage', 'vonage',
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO livekit_sip_bindings (
        id, org_id, project_source, project_credential_id, project_server_url,
        sip_endpoint_host, sip_username, sip_password_ciphertext, sip_password_iv,
        sip_password_tag, sip_password_key_version, desired_revision,
        remote_inbound_trunk_id, remote_dispatch_rule_id, observed_revision,
        secret_generation, remote_secret_generation, status
      ) VALUES (
        ${bindingId}, NULL, 'platform', NULL, 'wss://platform.livekit.cloud',
        'platform.sip.livekit.cloud', 'acalys-vonage-numbers', 'c', 'i', 't', 1,
        'fixture-revision', 'ST_binding', 'SDR_binding', 'fixture-revision', 1, 1, 'ready'
      )
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_vonage_1', ${orgId}, 'vonage', ${number}, 'Vonage line', 'requires_setup', ${accountId})
    `;
    vonage.addNumber(number.slice(1));
  });

  beforeEach(() => {
    sip ??= new FakeSip();
    const bindings = app.get(LiveKitSipBindingService) as unknown as Record<string, unknown>;
    // The binding's own digest trunk is converged; only the carrier-specific parts are under test.
    bindings.ensureForOrganization = async () => ({ bindingId, created: false });
    bindings.apply = async () => ({ kind: "ready", bindingId });
    (app.get(LiveKitSipAdminFactory) as unknown as Record<string, unknown>).forBinding = async () => sip;
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    if (previousBase === undefined) delete process.env.TELEPHONY_PUBLIC_BASE_URL;
    else process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase;
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("builds the address trunk on Vonage's ranges, then the application, then links the number", async () => {
    expect(await telephony.provisionNumber(orgId, "pn_vonage_1")).toMatchObject({ sip: "ready", carrier: "pending", code: "carrier_application_pending" });
    // Nothing is linked at Vonage until the application exists and converged.
    expect(vonage.numbers.get(number.slice(1))).not.toHaveProperty("app_id");
    const [application] = await sql`SELECT id FROM telephony_carrier_applications WHERE telephony_provider_account_id = ${accountId}`;
    expect(await applications.apply(application!.id)).toMatchObject({ kind: "ready" });
    expect(await telephony.provisionNumber(orgId, "pn_vonage_1")).toMatchObject({ sip: "ready", carrier: "ready", ready: true });

    const remote = [...vonage.applications.values()][0]!;
    expect(vonage.numbers.get(number.slice(1))).toMatchObject({ app_id: remote.id });
    expect(await numberRow("pn_vonage_1")).toMatchObject({ carrier_provisioning_status: "ready", carrier_owned_connection_id: remote.id });

    const [ipTrunk] = await sql`SELECT id, status FROM livekit_sip_ip_trunks WHERE sip_binding_id = ${bindingId} AND trust_key = 'carrier:vonage'`;
    expect(ipTrunk).toMatchObject({ status: "ready" });
    const trunk = sip.trunks.find((entry) => ownsSipObject(entry.metadata, ipTrunk!.id))!;
    // CIDR ranges reach LiveKit exactly as published, and the trunk presents no credential.
    expect([...trunk.allowedAddresses].sort()).toEqual([...telephonyProviderSpec("vonage")!.inboundSignalling!.addresses].sort());
    expect(trunk.allowedAddresses.every((entry) => entry.includes("/"))).toBe(true);
    expect(trunk).toMatchObject({ authUsername: "", password: "" });
    expect(await app.get(LiveKitSipIpTrunkService).isReady(bindingId, "carrier:vonage")).toBe(true);
  });

  it("is idempotent: a converged pass writes nothing to LiveKit or Vonage", async () => {
    sip.log.length = 0;
    vonage.log.length = 0;
    expect(await telephony.provisionNumber(orgId, "pn_vonage_1")).toMatchObject({ ready: true });
    expect(sip.log).toEqual([]);
    expect(vonage.log).toEqual([]);
  });

  it("repairs a number the customer re-pointed at another application", async () => {
    const remote = [...vonage.applications.values()][0]!;
    const record = vonage.numbers.get(number.slice(1))!;
    record.app_id = "00000000-0000-4000-8000-000000000000";
    record.voiceCallbackValue = "00000000-0000-4000-8000-000000000000";
    expect(await telephony.provisionNumber(orgId, "pn_vonage_1")).toMatchObject({ carrier: "ready", ready: true });
    expect(record).toMatchObject({ app_id: remote.id, voiceCallbackType: "app", voiceCallbackValue: remote.id });
  });

  it("repairs an application whose settings drifted, back to Acalys' own", async () => {
    const remote = [...vonage.applications.values()][0]!;
    remote.capabilities.voice!.webhooks.fallback_answer_url = { address: "https://old.example/ncco", http_method: "GET" };
    remote.capabilities.voice!.signed_callbacks = false;
    const [application] = await sql`SELECT id FROM telephony_carrier_applications WHERE telephony_provider_account_id = ${accountId}`;
    expect(await applications.apply(application!.id)).toMatchObject({ kind: "ready" });
    expect(remote.capabilities.voice!.webhooks.fallback_answer_url).toBeUndefined();
    expect(remote.capabilities.voice!.signed_callbacks).toBe(true);
    // Repaired in place: still the one application, still linked.
    expect(vonage.applications.size).toBe(1);
  });
});
