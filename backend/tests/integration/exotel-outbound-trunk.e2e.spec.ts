import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { FakeExotel } from "../helpers/fake-exotel.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { CarrierApplicationService } from "../../src/modules/telephony/carrier-application/carrier-application.service.js";
import { OutboundTrunkBindingService } from "../../src/modules/telephony/outbound/outbound-trunk-binding.service.js";
import {
  OutboundTrunkObjectGoneError,
  type LiveKitOutboundTrunkPort,
} from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import type { OutboundTrunkDesiredSpec } from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";
import { ExotelSipTerminationAdapter } from "../../src/modules/telephony/providers/exotel/exotel-sip-termination.adapter.js";
import { exotelCredentials } from "../../src/modules/telephony/providers/telephony-provider-specs.js";

const ACCOUNT = { accountSid: "acmeindia1", apiKey: "exotel-key-fixture", apiToken: "exotel-token-fixture", region: "mumbai" };
const TRUNK = "trmum1f708622631150902801a1n";

/** LiveKit, which only ever presents a credential that exists on the account's trunk with this password. */
class FakeLiveKit implements LiveKitOutboundTrunkPort {
  trunks: Array<OutboundTrunkDesiredSpec["livekit"] & { id: string; authPassword: string }> = [];
  log: string[] = [];
  private next = 0;

  constructor(private readonly exotel: FakeExotel) {}

  async observe(bindingId: string) {
    const trunk = this.trunks.find((entry) => entry.metadata.includes(bindingId));
    return trunk ? { ...trunk, numbers: [...trunk.numbers], headers: { ...trunk.headers } } : null;
  }

  private check(spec: OutboundTrunkDesiredSpec, password: string): void {
    expect(spec.livekit).toMatchObject({ address: "in.voip.exotel.com:5070", transport: "tcp" });
    const credential = (this.exotel.credentials.get(TRUNK) ?? []).find((entry) => entry.user_name === spec.livekit.authUsername);
    expect(credential, "the credential exists on the account's trunk").toBeDefined();
    expect(credential!.password).toBe(password);
  }

  async create(spec: OutboundTrunkDesiredSpec, authPassword: string) {
    this.log.push("create");
    this.exotel.log.push("livekit:create");
    this.check(spec, authPassword);
    const id = `ST_${++this.next}`;
    this.trunks.push({ id, ...spec.livekit, numbers: [...spec.livekit.numbers], authPassword });
    return { id };
  }

  async update(id: string, spec: OutboundTrunkDesiredSpec, authPassword: string) {
    this.log.push("update");
    this.exotel.log.push("livekit:update");
    this.check(spec, authPassword);
    const index = this.trunks.findIndex((entry) => entry.id === id);
    if (index < 0) throw new OutboundTrunkObjectGoneError();
    this.trunks[index] = { id, ...spec.livekit, numbers: [...spec.livekit.numbers], authPassword };
  }

  async delete(id: string) {
    this.log.push("delete");
    this.exotel.log.push("livekit:delete");
    this.trunks = this.trunks.filter((entry) => entry.id !== id);
  }
}

describe.sequential("Exotel outbound: credentials on the owned trunk, LiveKit on the digest edge", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let service: OutboundTrunkBindingService;
  let orgId: string;
  let bindingId: string;
  let applicationReady = false;
  const exotel = new FakeExotel(ACCOUNT.accountSid, ACCOUNT.apiKey, ACCOUNT.apiToken);
  const livekit = new FakeLiveKit(exotel);
  const accountId = "telacct_exotel_outbound";
  const singaporeAccountId = "telacct_exotel_singapore";

  const binding = async (id = bindingId) => (await sql<Array<Record<string, any>>>`
    SELECT * FROM telephony_outbound_trunk_bindings WHERE id = ${id}`)[0]!;
  const owned = () => (exotel.credentials.get(TRUNK) ?? []).filter((entry) => entry.user_name.startsWith("acx"));
  /** One timeline: Exotel's writes and LiveKit's, in the order they happened. */
  const writes = () => exotel.log;

  async function account(id: string, region: string): Promise<void> {
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify({ ...ACCOUNT, region }), telephonyProviderAccountSecretAad(orgId, id));
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${id}, ${orgId}, 'exotel', ${id}, ${id}, ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 4, prepare: false });
    service = app.get(OutboundTrunkBindingService);
    orgId = (await signup(app, "exotel-outbound@example.test", "Exotel Outbound")).body.organization.id;
    await account(accountId, "mumbai");
    await account(singaporeAccountId, "singapore");
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_exotel_out', ${orgId}, 'exotel', '+918047115777', 'Outbound line', 'requires_setup', ${accountId}),
             ('pn_exotel_sg', ${orgId}, 'exotel', '+6531234567', 'Singapore line', 'requires_setup', ${singaporeAccountId})
    `;
    exotel.trunks.set(TRUNK, { trunk_sid: TRUNK, trunk_name: "acalys_0a1b2c3d4", status: "active", domain_name: "acmeindia1.pstn.exotel.com" });
    // The application (and the ExoPhones' mapping to it) is number provisioning's; it is covered there.
    const applications = app.get(CarrierApplicationService) as unknown as Record<string, unknown>;
    applications.readyRemoteApplicationId = async (id: string) => (applicationReady && id === accountId ? TRUNK : null);
    applications.remoteApplicationId = async (id: string) => (id === accountId ? TRUNK : null);
  });

  beforeEach(() => {
    // The REAL Exotel adapter, over Exotel's API served from memory.
    service.exotelCarriers = (credentials) => new ExotelSipTerminationAdapter(exotelCredentials(credentials), { fetch: exotel.fetch });
    service.livekit = async () => livekit;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await app?.close();
  });

  it("records an Exotel binding under Exotel's digest edge, and waits for the account's trunk", async () => {
    bindingId = (await service.ensureForAccount(orgId, accountId)).bindingId;
    expect(await binding()).toMatchObject({ provider_key: "exotel", carrier_domain_name: "in.voip.exotel.com", status: "pending" });
    expect(await service.apply(bindingId)).toMatchObject({ kind: "failed", code: "carrier_application_not_ready", retryable: true });
    expect(writes()).toEqual([]);
  });

  it("refuses an account outside the Mumbai cluster rather than guessing an edge", async () => {
    const singapore = (await service.ensureForAccount(orgId, singaporeAccountId)).bindingId;
    expect(await service.apply(singapore)).toMatchObject({ kind: "failed", code: "exotel_outbound_region_unsupported", retryable: false });
    expect(writes()).toEqual([]);
  });

  it("creates the credential on the trunk, then LiveKit on in.voip.exotel.com:5070, adopting a lost create", async () => {
    applicationReady = true;
    exotel.loseResponseOf.add(`POST /v2/accounts/acmeindia1/trunks/${TRUNK}/credentials`);
    expect(await service.apply(bindingId)).toMatchObject({ kind: "failed", code: "carrier_unavailable", retryable: true });
    expect(owned()).toHaveLength(1);
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(owned()).toHaveLength(1);
    const credential = owned()[0]!;
    expect(credential.friendly_name).toBe("acalys-outbound-g1");
    expect(livekit.trunks[0]).toMatchObject({
      address: "in.voip.exotel.com:5070", transport: "tcp", authUsername: credential.user_name, numbers: ["+918047115777"],
    });
    expect(await binding()).toMatchObject({
      status: "ready", carrier_trunk_sid: TRUNK, carrier_credential_list_sid: credential.id,
      carrier_secret_generation: 1, livekit_secret_generation: 1,
    });
  });

  it("is a read-only no-op when nothing has drifted, and recreates a credential deleted at Exotel", async () => {
    exotel.log.length = 0;
    livekit.log.length = 0;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(writes()).toEqual([]);
    exotel.credentials.set(TRUNK, []);
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(owned()).toHaveLength(1);
    expect(livekit.trunks[0]!.authPassword).toBe(owned()[0]!.password);
  });

  it("rotates without a gap and leaves the customer's own credentials on the trunk alone", async () => {
    exotel.credentials.get(TRUNK)!.push({ id: "cust-1", user_name: "office_pbx", friendly_name: "their pbx", password: "theirs-123" });
    const before = owned()[0]!;
    await service.rotateSecret(bindingId);
    exotel.log.length = 0;
    livekit.log.length = 0;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(owned()).toHaveLength(1);
    expect(owned()[0]!.user_name).not.toBe(before.user_name);
    expect(livekit.trunks[0]!.authUsername).toBe(owned()[0]!.user_name);
    // New credential, then LiveKit moved onto it, then the old one deleted.
    expect(writes()).toEqual([
      `POST /v2/accounts/acmeindia1/trunks/${TRUNK}/credentials`,
      "livekit:update",
      `DELETE /v2/accounts/acmeindia1/trunks/${TRUNK}/credentials`,
    ]);
    expect(exotel.credentials.get(TRUNK)!.find((entry) => entry.id === "cust-1")).toMatchObject({ password: "theirs-123" });
  });

  it("tears down LiveKit and its own credentials, keeps the trunk the inbound numbers use, and erases the password", async () => {
    await service.requestDeprovision(bindingId);
    expect(await service.apply(bindingId)).toEqual({ kind: "deleted", bindingId });
    expect(livekit.trunks).toEqual([]);
    expect(owned()).toEqual([]);
    expect(exotel.trunks.has(TRUNK)).toBe(true);
    expect(exotel.credentials.get(TRUNK)!.map((entry) => entry.id)).toEqual(["cust-1"]);
    expect(await binding()).toMatchObject({ status: "deleted", sip_password_ciphertext: null });
  });
});
