import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { OutboundTrunkBindingService } from "../../src/modules/telephony/outbound/outbound-trunk-binding.service.js";
import { OutboundTrunkObjectGoneError, type LiveKitOutboundTrunkPort } from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import type { OutboundTrunkDesiredSpec } from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";

const ACCOUNT = {
  apiKey: "a1b2c3d4", apiSecret: "Vonage-api-secret-fixture", signatureSecret: "vonage-signature-secret-fixture-0123",
};
const TRUNK = { domain: "acme-voice", region: "us", username: "acme.trunk", password: "Vonage-Trunk-Passw0rd-1234" };

class FakeLiveKit implements LiveKitOutboundTrunkPort {
  trunks: Array<OutboundTrunkDesiredSpec["livekit"] & { id: string; authPassword: string }> = [];
  log: string[] = [];
  private next = 0;
  async observe(bindingId: string) {
    const trunk = this.trunks.find((entry) => entry.metadata.includes(bindingId));
    return trunk ? { ...trunk, numbers: [...trunk.numbers], headers: { ...trunk.headers } } : null;
  }
  async create(spec: OutboundTrunkDesiredSpec, authPassword: string) {
    this.log.push("create");
    const id = `ST_${++this.next}`;
    this.trunks.push({ id, ...spec.livekit, numbers: [...spec.livekit.numbers], authPassword });
    return { id };
  }
  async update(id: string, spec: OutboundTrunkDesiredSpec, authPassword: string) {
    this.log.push("update");
    const index = this.trunks.findIndex((entry) => entry.id === id);
    if (index < 0) throw new OutboundTrunkObjectGoneError();
    this.trunks[index] = { id, ...spec.livekit, numbers: [...spec.livekit.numbers], authPassword };
  }
  async delete(id: string) {
    this.log.push("delete");
    this.trunks = this.trunks.filter((entry) => entry.id !== id);
  }
}

describe.sequential("Vonage outbound: LiveKit dials the customer's Vonage SIP trunk", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let service: OutboundTrunkBindingService;
  let orgId: string;
  let bindingId: string;
  const livekit = new FakeLiveKit();
  const accountId = "telacct_vonage_outbound";

  const binding = async () => (await sql<Array<Record<string, any>>>`SELECT * FROM telephony_outbound_trunk_bindings WHERE id = ${bindingId}`)[0]!;

  async function rotate(credentials: Record<string, unknown>): Promise<void> {
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify(credentials), telephonyProviderAccountSecretAad(orgId, accountId));
    await sql`
      UPDATE telephony_provider_accounts
         SET secret_ciphertext = ${sealed.ciphertext}, secret_iv = ${sealed.iv}, secret_tag = ${sealed.tag},
             encryption_key_version = ${sealed.keyVersion}, secret_version = secret_version + 1, secret_rotated_at = now()
       WHERE id = ${accountId}`;
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 4, prepare: false });
    service = app.get(OutboundTrunkBindingService);
    orgId = (await signup(app, "vonage-outbound@example.test", "Vonage Outbound")).body.organization.id;
    // First without a declared SIP trunk: inbound-only, which cannot place calls.
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify(ACCOUNT), telephonyProviderAccountSecretAad(orgId, accountId));
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'vonage', 'Vonage', 'vonage', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_vonage_out', ${orgId}, 'vonage', '+14155550100', 'Vonage line', 'requires_setup', ${accountId})
    `;
  });

  beforeEach(() => {
    service.livekit = async () => livekit;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await app?.close();
  });

  it("cannot place calls until the account declares its Vonage SIP trunk, and heals once it does", async () => {
    bindingId = (await service.ensureForAccount(orgId, accountId)).bindingId;
    expect(await binding()).toMatchObject({ provider_key: "vonage", carrier_domain_name: "customer-vonage" });
    expect(await service.apply(bindingId)).toMatchObject({ kind: "failed", code: "vonage_sip_trunk_required", retryable: false });
    expect(livekit.trunks).toEqual([]);

    await rotate({ ...ACCOUNT, sipTrunk: TRUNK });
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
  });

  it("points LiveKit at the trunk's regional endpoint with its digest, and stores no secret in the binding", async () => {
    expect(livekit.trunks[0]).toMatchObject({
      address: "acme-voice.sip-us.vonage.com:5060", transport: "tcp", authUsername: "acme.trunk",
      authPassword: "Vonage-Trunk-Passw0rd-1234", numbers: ["+14155550100"],
    });
    const [row] = await sql`SELECT row_to_json(b)::text AS body FROM telephony_outbound_trunk_bindings b WHERE id = ${bindingId}`;
    expect(row!.body).not.toContain("Vonage-Trunk-Passw0rd-1234");
    expect(row!.body).not.toContain("acme-voice");
    expect(await binding()).toMatchObject({ status: "ready", failure_code: null });
  });

  it("is a read-only no-op when converged, and writes a rotated password though nothing observable changed", async () => {
    livekit.log.length = 0;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(livekit.log).toEqual([]);
    await rotate({ ...ACCOUNT, sipTrunk: { ...TRUNK, password: "Rotated-Trunk-Passw0rd-9999" } });
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(livekit.log).toEqual(["update"]);
    expect(livekit.trunks[0]!.authPassword).toBe("Rotated-Trunk-Passw0rd-9999");
  });

  it("follows the account when the trunk's domain or region changes", async () => {
    await rotate({ ...ACCOUNT, sipTrunk: { ...TRUNK, domain: "acme-eu-voice", region: "eu", username: "acme.eu" } });
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(livekit.trunks[0]).toMatchObject({ address: "acme-eu-voice.sip-eu.vonage.com:5060", authUsername: "acme.eu" });
  });

  it("tears down only LiveKit's trunk and erases the binding's password", async () => {
    await service.requestDeprovision(bindingId);
    expect(await service.apply(bindingId)).toEqual({ kind: "deleted", bindingId });
    expect(livekit.trunks).toEqual([]);
    expect(await binding()).toMatchObject({ status: "deleted", sip_password_ciphertext: null });
  });
});
