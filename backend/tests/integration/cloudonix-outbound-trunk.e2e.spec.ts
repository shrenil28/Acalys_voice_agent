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
import { CloudonixSipTerminationAdapter } from "../../src/modules/telephony/providers/cloudonix/cloudonix-sip-termination.adapter.js";
import { cloudonixCredentials } from "../../src/modules/telephony/providers/telephony-provider-specs.js";

const DOMAIN = "acme.cloudonix.net";
const API_KEY = "cloudonix-api-key-fixture";
const ALIAS = "f47ac10b-58cc-4372-a567-0e02b2c3d479";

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

describe.sequential("Cloudonix outbound: LiveKit dials the domain's auto alias", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let service: OutboundTrunkBindingService;
  let orgId: string;
  let bindingId: string;
  let aliases: Array<Record<string, unknown>> = [{ alias: "acme-main", type: "main" }, { alias: ALIAS, type: "auto", active: true }];
  const livekit = new FakeLiveKit();
  const accountId = "telacct_cloudonix_outbound";

  const binding = async () => (await sql<Array<Record<string, any>>>`
    SELECT * FROM telephony_outbound_trunk_bindings WHERE id = ${bindingId}`)[0]!;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 4, prepare: false });
    service = app.get(OutboundTrunkBindingService);
    orgId = (await signup(app, "cloudonix-outbound@example.test", "Cloudonix Outbound")).body.organization.id;
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify({ domain: DOMAIN, apiKey: API_KEY }), telephonyProviderAccountSecretAad(orgId, accountId));
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'cloudonix', 'Cloudonix', 'cloudonix', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_cx_out', ${orgId}, 'cloudonix', '+14155550123', 'Outbound line', 'requires_setup', ${accountId})
    `;
  });

  beforeEach(() => {
    // The REAL Cloudonix adapter over the domain object, served from memory.
    service.cloudonixCarriers = (credentials) => new CloudonixSipTerminationAdapter(cloudonixCredentials(credentials), {
      fetch: async (url, init) => {
        expect(String(url)).toBe(`https://api.cloudonix.io/customers/self/domains/${DOMAIN}`);
        expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${API_KEY}`);
        return new Response(JSON.stringify({ domain: DOMAIN, active: true, aliases }), { status: 200 });
      },
    });
    service.livekit = async () => livekit;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await app?.close();
  });

  it("records a Cloudonix binding under the alias domain marker, and points LiveKit at the alias with no credential", async () => {
    bindingId = (await service.ensureForAccount(orgId, accountId)).bindingId;
    expect(await binding()).toMatchObject({ provider_key: "cloudonix", carrier_domain_name: "sip.cloudonix.net" });
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(livekit.trunks[0]).toMatchObject({
      address: `${ALIAS}.sip.cloudonix.net`, transport: "tcp", authUsername: "", authPassword: "", numbers: ["+14155550123"],
    });
    // The alias admits calls by itself: Acalys keeps it nowhere of its own.
    const [row] = await sql`SELECT row_to_json(b)::text AS body FROM telephony_outbound_trunk_bindings b WHERE id = ${bindingId}`;
    expect(row!.body).not.toContain(ALIAS);
  });

  it("is a read-only no-op when converged, and follows a changed alias", async () => {
    livekit.log.length = 0;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(livekit.log).toEqual([]);
    aliases = [{ alias: "a1b2c3d4-0000-4000-8000-000000000001", type: "auto" }];
    await sql`UPDATE telephony_outbound_trunk_bindings SET status = 'degraded', failure_code = 'drift:livekit_address' WHERE id = ${bindingId}`;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(livekit.trunks[0]!.address).toBe("a1b2c3d4-0000-4000-8000-000000000001.sip.cloudonix.net");
  });

  it("fails without an auto alias, needing the customer, and tears down only LiveKit's trunk", async () => {
    aliases = [];
    await sql`UPDATE telephony_outbound_trunk_bindings SET status = 'degraded', failure_code = 'drift:x' WHERE id = ${bindingId}`;
    expect(await service.apply(bindingId)).toMatchObject({ kind: "failed", code: "cloudonix_inbound_alias_absent", retryable: false });
    await service.requestDeprovision(bindingId);
    expect(await service.apply(bindingId)).toEqual({ kind: "deleted", bindingId });
    expect(livekit.trunks).toEqual([]);
    expect(await binding()).toMatchObject({ status: "deleted", sip_password_ciphertext: null });
  });
});
