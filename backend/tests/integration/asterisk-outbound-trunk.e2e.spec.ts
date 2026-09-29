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
import type { CarrierCredentialVerificationOutcome } from "../../src/modules/telephony/providers/credential-probe.js";

const PBX = {
  host: "pbx.example.com", port: 5061, transport: "tls", signallingAddresses: ["203.0.114.10"],
  inboundUsername: "acalys-in", inboundPassword: "Inbound-Passw0rd-1234",
  outboundUsername: "acalys-out", outboundPassword: "Outbound-Passw0rd-5678",
};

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

describe.sequential("Asterisk outbound: LiveKit dials the customer's PBX", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let service: OutboundTrunkBindingService;
  let orgId: string;
  let bindingId: string;
  let hostCheck: CarrierCredentialVerificationOutcome = { outcome: "valid" };
  const livekit = new FakeLiveKit();
  const accountId = "telacct_asterisk_outbound";

  const binding = async () => (await sql<Array<Record<string, any>>>`SELECT * FROM telephony_outbound_trunk_bindings WHERE id = ${bindingId}`)[0]!;

  async function rotate(credentials: typeof PBX): Promise<void> {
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
    orgId = (await signup(app, "pbx-outbound@example.test", "PBX Outbound")).body.organization.id;
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify(PBX), telephonyProviderAccountSecretAad(orgId, accountId));
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'asterisk', 'Office PBX', 'office pbx', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_pbx_out', ${orgId}, 'asterisk', '+14155550100', 'PBX line', 'requires_setup', ${accountId})
    `;
  });

  beforeEach(() => {
    service.pbxHostCheck = async () => hostCheck;
    service.livekit = async () => livekit;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await app?.close();
  });

  it("points LiveKit at the PBX's host, port and transport with the digest the PBX expects", async () => {
    bindingId = (await service.ensureForAccount(orgId, accountId)).bindingId;
    expect(await binding()).toMatchObject({ provider_key: "asterisk", carrier_domain_name: "customer-pbx" });
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(livekit.trunks[0]).toMatchObject({
      address: "pbx.example.com:5061", transport: "tls", authUsername: "acalys-out",
      authPassword: "Outbound-Passw0rd-5678", numbers: ["+14155550100"],
    });
    const [row] = await sql`SELECT row_to_json(b)::text AS body FROM telephony_outbound_trunk_bindings b WHERE id = ${bindingId}`;
    expect(row!.body).not.toContain("Outbound-Passw0rd-5678");
  });

  it("is a read-only no-op when converged, and writes a rotated password though nothing observable changed", async () => {
    livekit.log.length = 0;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(livekit.log).toEqual([]);
    await rotate({ ...PBX, outboundPassword: "Rotated-Outb0und-9999" });
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(livekit.log).toEqual(["update"]);
    expect(livekit.trunks[0]!.authPassword).toBe("Rotated-Outb0und-9999");
  });

  it("stops dialling a host whose name has turned inward, and waits out one that does not resolve", async () => {
    hostCheck = { outcome: "rejected", failureCode: "provider_host_not_public" };
    expect(await service.apply(bindingId)).toMatchObject({ kind: "failed", code: "pbx_host_not_public", retryable: false });
    hostCheck = { outcome: "inconclusive", failureCode: "provider_host_unresolvable" };
    expect(await service.apply(bindingId)).toMatchObject({ kind: "failed", code: "pbx_host_unresolvable", retryable: true });
    hostCheck = { outcome: "valid" };
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
  });

  it("tears down only LiveKit's trunk and erases the binding's password", async () => {
    await service.requestDeprovision(bindingId);
    expect(await service.apply(bindingId)).toEqual({ kind: "deleted", bindingId });
    expect(livekit.trunks).toEqual([]);
    expect(await binding()).toMatchObject({ status: "deleted", sip_password_ciphertext: null });
  });
});
