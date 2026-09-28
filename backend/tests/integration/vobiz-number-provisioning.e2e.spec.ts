import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { FakeSip } from "../helpers/fake-livekit-sip.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { CarrierNumberProvisioningService } from "../../src/modules/telephony/carrier-number-provisioning.service.js";
import { CarrierApplicationService } from "../../src/modules/telephony/carrier-application/carrier-application.service.js";
import type { CarrierApplicationPort } from "../../src/modules/telephony/carrier-application/carrier-application.port.js";
import type {
  ApplicationNumberDesired,
  ApplicationRoutedNumber,
} from "../../src/modules/telephony/carrier-application/application-number.js";
import { LiveKitSipAdminFactory } from "../../src/modules/telephony/livekit-sip-admin.factory.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
import { LiveKitSipIpTrunkService } from "../../src/modules/telephony/livekit-sip-ip-trunk.service.js";
import { ownsSipObject } from "../../src/modules/telephony/livekit-sip-spec.js";
import { TelephonyProvisioningService } from "../../src/modules/telephony/telephony-provisioning.service.js";
import { telephonyProviderSpec } from "../../src/modules/telephony/providers/telephony-provider-specs.js";

/** A Vobiz account's numbers: attached to an application, or not. */
class FakeNumbers {
  records = new Map<string, ApplicationRoutedNumber>();
  writes: Array<[string, string]> = [];

  add(number: string): void {
    this.records.set(number, { id: number, phoneNumber: number, connectionId: "", diversions: [], active: true, status: "active" });
  }

  async observe(number: string) {
    const record = this.records.get(number);
    return record ? { ...record } : null;
  }

  async apply(record: ApplicationRoutedNumber, desired: ApplicationNumberDesired) {
    this.writes.push([record.phoneNumber, desired.connectionId]);
    this.records.set(record.phoneNumber, { ...this.records.get(record.phoneNumber)!, connectionId: desired.connectionId });
  }
}

const readyApplications: CarrierApplicationPort = {
  find: async () => null,
  get: async (id) => ({ id, drift: [] }),
  create: async () => ({ id: "20577609616603585" }),
  update: async () => undefined,
  delete: async () => undefined,
};

describe.sequential("Vobiz number provisioning", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let telephony: TelephonyProvisioningService;
  let applications: CarrierApplicationService;
  let numbers: FakeNumbers;
  let sip: FakeSip;
  let orgId: string;
  let previousBase: string | undefined;
  let bindingReady = true;
  const accountId = "telacct_vobiz_numbers";
  const bindingId = "lksip_vobiz_numbers";

  const numberRow = async (id: string) => (await sql<Array<Record<string, any>>>`SELECT * FROM phone_numbers WHERE id = ${id}`)[0]!;

  beforeAll(async () => {
    previousBase = process.env.TELEPHONY_PUBLIC_BASE_URL;
    process.env.TELEPHONY_PUBLIC_BASE_URL = "https://acalys.example";
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    telephony = app.get(TelephonyProvisioningService);
    applications = app.get(CarrierApplicationService);
    const owner = await signup(app, "vobiz-numbers@example.test", "Vobiz Numbers");
    orgId = owner.body.organization.id;
    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ authId: "MA_PU0XU668", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" }),
      telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name,
        secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'vobiz', 'Vobiz', 'vobiz',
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
        'platform.sip.livekit.cloud', 'acalys-vobiz-numbers', 'c', 'i', 't', 1,
        'fixture-revision', 'ST_binding', 'SDR_binding', 'fixture-revision', 1, 1, 'ready'
      )
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_vobiz_1', ${orgId}, 'vobiz', '+918012345678', 'Vobiz line', 'requires_setup', ${accountId})
    `;
  });

  beforeEach(() => {
    numbers ??= new FakeNumbers();
    sip ??= new FakeSip();
    const bindings = app.get(LiveKitSipBindingService) as unknown as Record<string, unknown>;
    // The binding's own digest trunk is converged; only the carrier-specific parts are under test.
    bindings.ensureForOrganization = async () => ({ bindingId, created: false });
    bindings.apply = async () => (bindingReady ? { kind: "ready", bindingId } : { kind: "failed", bindingId, code: "livekit_unavailable" });
    (app.get(LiveKitSipAdminFactory) as unknown as Record<string, unknown>).forBinding = async () => sip;
    app.get(CarrierNumberProvisioningService).applicationNumbers = () => numbers;
    applications.applications = () => readyApplications;
  });

  afterAll(async () => {
    if (previousBase === undefined) delete process.env.TELEPHONY_PUBLIC_BASE_URL;
    else process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase;
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("builds the address-trusted trunk before anything is asked of Vobiz, and holds the carrier while it is not ready", async () => {
    numbers.add("+918012345678");
    // LiveKit refuses the trunk: the SIP half is not ready, and Vobiz is never touched.
    const create = sip.createInboundTrunk.bind(sip);
    sip.createInboundTrunk = async () => { throw Object.assign(new Error("livekit down"), { status: 503 }); };
    const refused = await telephony.provisionNumber(orgId, "pn_vobiz_1");
    expect(refused).toMatchObject({ sip: expect.stringMatching(/^(failed|degraded)$/), carrier: "absent", ready: false, retryable: true });
    expect(refused.code).toMatch(/^sip_ip_trunk_/);
    expect(numbers.writes).toEqual([]);
    expect(await sql`SELECT id FROM telephony_carrier_applications WHERE telephony_provider_account_id = ${accountId}`).toHaveLength(0);
    sip.createInboundTrunk = create;
  });

  it("then routes the number through the application once the trunk trusts exactly Vobiz's addresses", async () => {
    // First pass asks for the account's application; the application converges; then the number.
    expect(await telephony.provisionNumber(orgId, "pn_vobiz_1")).toMatchObject({ sip: "ready", carrier: "pending", code: "carrier_application_pending" });
    const [application] = await sql`SELECT id FROM telephony_carrier_applications WHERE telephony_provider_account_id = ${accountId}`;
    expect(await applications.apply(application!.id)).toMatchObject({ kind: "ready" });
    expect(await telephony.provisionNumber(orgId, "pn_vobiz_1")).toMatchObject({ sip: "ready", carrier: "ready", ready: true });
    expect(numbers.records.get("+918012345678")).toMatchObject({ connectionId: "20577609616603585" });
    expect(await numberRow("pn_vobiz_1")).toMatchObject({ carrier_provisioning_status: "ready", carrier_owned_connection_id: "20577609616603585" });

    const [ipTrunk] = await sql`SELECT id, status FROM livekit_sip_ip_trunks WHERE sip_binding_id = ${bindingId} AND trust_key = 'carrier:vobiz'`;
    expect(ipTrunk).toMatchObject({ status: "ready" });
    const trunk = sip.trunks.find((entry) => ownsSipObject(entry.metadata, ipTrunk!.id))!;
    expect([...trunk.allowedAddresses].sort()).toEqual([...telephonyProviderSpec("vobiz")!.inboundSignalling!.addresses].sort());
    expect(trunk).toMatchObject({ authUsername: "", password: "" });
    expect(await app.get(LiveKitSipIpTrunkService).isReady(bindingId, "carrier:vobiz")).toBe(true);
  });

  it("is idempotent: a converged pass writes nothing to LiveKit or Vobiz", async () => {
    sip.log.length = 0;
    numbers.writes = [];
    expect(await telephony.provisionNumber(orgId, "pn_vobiz_1")).toMatchObject({ ready: true });
    expect(sip.log).toEqual([]);
    expect(numbers.writes).toEqual([]);
  });
});
