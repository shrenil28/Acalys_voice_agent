import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { CarrierNumberProvisioningService } from "../../src/modules/telephony/carrier-number-provisioning.service.js";
import { CarrierApplicationService } from "../../src/modules/telephony/carrier-application/carrier-application.service.js";
import type { CarrierApplicationPort } from "../../src/modules/telephony/carrier-application/carrier-application.port.js";
import { CarrierPermissionError } from "../../src/modules/telephony/carrier-number-admin.port.js";
import {
  telnyxDiversions,
  type TelnyxNumberDesired,
  type TelnyxNumberRecord,
} from "../../src/modules/telephony/providers/telnyx/telnyx-number-admin.adapter.js";

/** A Telnyx account's numbers, with settings Acalys may not be allowed to change. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

class FakeNumbers {
  records = new Map<string, Mutable<TelnyxNumberRecord>>();
  writes: Array<[string, string]> = [];
  refuseDiversionFix = false;

  add(number: string, overrides: Partial<TelnyxNumberRecord> = {}): void {
    this.records.set(number, {
      id: `num-${this.records.size + 1}`, phoneNumber: number, status: "active", connectionId: "previous-vendor",
      translatedNumber: "", forwarding: { enabled: true, forwardsTo: "", type: "" }, diversions: [], active: true, ...overrides,
    });
  }

  /** Read as the real adapter reads: diversions and activity derived from the settings now. */
  async observe(number: string) {
    const record = this.records.get(number);
    if (!record) return null;
    const copy = structuredClone(record);
    return { ...copy, diversions: telnyxDiversions(copy), active: copy.status === "active" };
  }

  async apply(record: TelnyxNumberRecord, desired: TelnyxNumberDesired) {
    const held = this.records.get(record.phoneNumber)!;
    this.writes.push([record.phoneNumber, desired.connectionId]);
    held.connectionId = desired.connectionId;
    if (desired.connectionId !== "") {
      if (this.refuseDiversionFix && (held.forwarding.forwardsTo !== "" || held.translatedNumber !== "")) {
        throw new CarrierPermissionError("restricted key");
      }
      held.forwarding = { ...held.forwarding, enabled: false };
      held.translatedNumber = "";
    }
  }
}

const readyApplications: CarrierApplicationPort = {
  find: async () => null,
  get: async (id) => ({ id, drift: [] }),
  create: async () => ({ id: "app-remote-7" }),
  update: async () => undefined,
  delete: async () => undefined,
};

describe.sequential("Telnyx number provisioning", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let provisioning: CarrierNumberProvisioningService;
  let applications: CarrierApplicationService;
  let numbers: FakeNumbers;
  let orgId: string;
  let previousBase: string | undefined;
  const accountId = "telacct_telnyx_numbers";

  async function register(id: string, number: string): Promise<void> {
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES (${id}, ${orgId}, 'telnyx', ${number}, 'Telnyx line', 'requires_setup', ${accountId})
    `;
  }
  const numberRow = async (id: string) => (await sql<Array<Record<string, any>>>`SELECT * FROM phone_numbers WHERE id = ${id}`)[0]!;

  beforeAll(async () => {
    previousBase = process.env.TELEPHONY_PUBLIC_BASE_URL;
    process.env.TELEPHONY_PUBLIC_BASE_URL = "https://acalys.example";
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    provisioning = app.get(CarrierNumberProvisioningService);
    applications = app.get(CarrierApplicationService);
    const owner = await signup(app, "telnyx-numbers@example.test", "Telnyx Numbers");
    orgId = owner.body.organization.id;
    const der = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ apiKey: `KEY${"e".repeat(40)}`, publicKey: der.subarray(der.length - 32).toString("base64") }),
      telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name,
        secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'telnyx', 'Telnyx', 'telnyx',
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
  });

  beforeEach(() => {
    numbers ??= new FakeNumbers();
    provisioning.applicationNumbers = () => numbers;
    applications.applications = () => readyApplications;
  });

  afterAll(async () => {
    if (previousBase === undefined) delete process.env.TELEPHONY_PUBLIC_BASE_URL;
    else process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase;
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("waits for the account's application before touching the number, and asks for one", async () => {
    numbers.add("+14155553000", { forwarding: { enabled: true, forwardsTo: "+14155550000", type: "on-failure" } });
    await register("pn_telnyx_1", "+14155553000");
    expect(await provisioning.provision(orgId, "pn_telnyx_1")).toEqual({
      kind: "pending", phoneNumberId: "pn_telnyx_1", code: "carrier_application_pending",
    });
    expect(numbers.writes).toEqual([]);
    expect(await numberRow("pn_telnyx_1")).toMatchObject({ carrier_provisioning_status: "pending", carrier_failure_code: "carrier_application_pending" });
    const [application] = await sql`SELECT id, status FROM telephony_carrier_applications WHERE telephony_provider_account_id = ${accountId}`;
    expect(application).toMatchObject({ status: "pending" });
    // Still pending while the application is not ready.
    expect(await provisioning.provision(orgId, "pn_telnyx_1")).toMatchObject({ kind: "pending" });
    expect(await applications.apply(application!.id)).toMatchObject({ kind: "ready" });
  });

  it("routes the number to the application, clears what diverts it, and reads it back", async () => {
    expect(await provisioning.provision(orgId, "pn_telnyx_1")).toEqual({ kind: "ready", phoneNumberId: "pn_telnyx_1" });
    expect(numbers.records.get("+14155553000")).toMatchObject({
      connectionId: "app-remote-7", forwarding: { enabled: false },
    });
    expect(await numberRow("pn_telnyx_1")).toMatchObject({
      carrier_provisioning_status: "ready", carrier_owned_connection_id: "app-remote-7", carrier_failure_code: null,
    });
    expect(await provisioning.isCarrierReady(orgId, "pn_telnyx_1")).toBe(true);
  });

  it("stops being ready the moment the application is no longer ready", async () => {
    await sql`UPDATE telephony_carrier_applications SET status = 'degraded', failure_code = 'drift:events_url'
               WHERE telephony_provider_account_id = ${accountId}`;
    expect(await provisioning.isCarrierReady(orgId, "pn_telnyx_1")).toBe(false);
    expect(await provisioning.provision(orgId, "pn_telnyx_1")).toMatchObject({
      kind: "requires_setup", code: "carrier_application_degraded",
    });
    const [application] = await sql`SELECT id FROM telephony_carrier_applications WHERE telephony_provider_account_id = ${accountId}`;
    expect(await applications.apply(application!.id)).toMatchObject({ kind: "ready" });
    expect(await provisioning.provision(orgId, "pn_telnyx_1")).toMatchObject({ kind: "ready" });
  });

  it("asks a person when the account will not let the diversion be cleared, and for numbers not yet active", async () => {
    numbers.add("+14155553001", { translatedNumber: "100" });
    await register("pn_telnyx_2", "+14155553001");
    numbers.refuseDiversionFix = true;
    expect(await provisioning.provision(orgId, "pn_telnyx_2")).toMatchObject({ kind: "requires_setup", code: "carrier_permission_denied" });
    numbers.refuseDiversionFix = false;

    numbers.add("+14155553002", { status: "port-pending" });
    await register("pn_telnyx_3", "+14155553002");
    expect(await provisioning.provision(orgId, "pn_telnyx_3")).toMatchObject({
      kind: "requires_setup", code: "carrier_config_not_applied:number_status",
    });
    expect(await provisioning.isCarrierReady(orgId, "pn_telnyx_3")).toBe(false);

    await register("pn_telnyx_4", "+14155553099");
    expect(await provisioning.provision(orgId, "pn_telnyx_4")).toMatchObject({ kind: "failed", code: "carrier_number_absent" });
  });

  it("detaches a released number only while it still names Acalys' application", async () => {
    await sql`UPDATE phone_numbers SET deleted_at = now(), deletion_requested_at = now(), revision = revision + 1
               WHERE id IN ('pn_telnyx_1', 'pn_telnyx_2')`;
    numbers.writes = [];
    expect(await provisioning.release(orgId, "pn_telnyx_1")).toEqual({ kind: "released", phoneNumberId: "pn_telnyx_1" });
    expect(numbers.records.get("+14155553000")!.connectionId).toBe("");
    // pn_telnyx_2 was re-pointed by its owner since: somebody else's route is left alone.
    numbers.records.get("+14155553001")!.connectionId = "owner-app";
    expect(await provisioning.release(orgId, "pn_telnyx_2")).toEqual({ kind: "released", phoneNumberId: "pn_telnyx_2" });
    expect(numbers.records.get("+14155553001")!.connectionId).toBe("owner-app");
    expect(numbers.writes).toEqual([["+14155553000", ""]]);
  });
});
