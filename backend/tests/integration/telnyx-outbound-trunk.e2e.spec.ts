import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { Database } from "../../src/common/db/database.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { OutboundTrunkBindingService } from "../../src/modules/telephony/outbound/outbound-trunk-binding.service.js";
import { upsertOutboundCallingPolicy } from "../../src/modules/telephony/outbound/outbound-calling-policy.js";
import {
  OutboundTrunkObjectGoneError,
  OutboundTrunkUnavailableError,
  type LiveKitOutboundTrunkPort,
  type TelnyxCredentialObservation,
  type TelnyxProfileObservation,
  type TelnyxTerminationPort,
} from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import {
  destinationsForCallingCodes,
  type OutboundTrunkDesiredSpec,
} from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";

/** An in-memory Telnyx account: profiles and credential connections, with lost responses. */
class FakeTelnyx implements TelnyxTerminationPort {
  profiles: Array<TelnyxProfileObservation & { destinations: string[] }> = [];
  connections: Array<{ -readonly [K in keyof TelnyxCredentialObservation]: TelnyxCredentialObservation[K] } & { password: string }> = [];
  log: string[] = [];
  loseResponseOf = new Set<string>();
  private next = 0;

  private settle(name: string): void {
    if (this.loseResponseOf.delete(name)) throw new OutboundTrunkUnavailableError("carrier");
  }

  async findProfile(name: string) {
    const found = this.profiles.find((entry) => entry.name === name);
    return found ? { ...found, destinations: [...found.destinations].sort() } : null;
  }

  async createProfile(input: { name: string; destinations: readonly string[] }) {
    this.log.push("createProfile");
    const id = `p${++this.next}`;
    this.profiles.push({ id, name: input.name, destinations: [...input.destinations], enabled: true });
    this.settle("createProfile");
    return { id };
  }

  async updateProfile(id: string, input: { destinations: readonly string[] }) {
    this.log.push("updateProfile");
    const profile = this.profiles.find((entry) => entry.id === id)!;
    profile.destinations = [...input.destinations];
    (profile as { enabled: boolean }).enabled = true;
  }

  async deleteProfile(id: string) {
    this.log.push("deleteProfile");
    this.profiles = this.profiles.filter((entry) => entry.id !== id);
  }

  async listCredentials(namePrefix: string) {
    return this.connections.filter((entry) => entry.name.startsWith(namePrefix))
      .map(({ password: _password, ...rest }) => ({ ...rest }));
  }

  async createCredential(input: { name: string; userName: string; password: string; profileId: string }) {
    this.log.push(`createCredential:${input.userName}`);
    const id = `c${++this.next}`;
    this.connections.push({
      id, name: input.name, userName: input.userName, password: input.password,
      profileId: input.profileId, active: true, sipUriCalling: "disabled",
    });
    this.settle("createCredential");
    return { id };
  }

  async repairCredential(id: string, input: { profileId: string; password: string }) {
    this.log.push("repairCredential");
    const connection = this.connections.find((entry) => entry.id === id);
    if (!connection) throw new OutboundTrunkObjectGoneError();
    Object.assign(connection, { profileId: input.profileId, password: input.password, active: true, sipUriCalling: "disabled" });
  }

  async deleteCredential(id: string) {
    this.log.push("deleteCredential");
    this.connections = this.connections.filter((entry) => entry.id !== id);
  }

  passwordFor(userName: string): string | undefined {
    return this.connections.find((entry) => entry.userName === userName)?.password;
  }
}

class FakeLiveKit implements LiveKitOutboundTrunkPort {
  trunks: Array<OutboundTrunkDesiredSpec["livekit"] & { id: string; authPassword: string }> = [];
  log: string[] = [];
  private next = 0;

  constructor(private readonly telnyx: FakeTelnyx) {}

  async observe(bindingId: string) {
    const trunk = this.trunks.find((entry) => entry.metadata.includes(bindingId));
    return trunk ? { ...trunk, numbers: [...trunk.numbers], headers: { ...trunk.headers } } : null;
  }

  private check(spec: OutboundTrunkDesiredSpec, password: string): void {
    // LiveKit may only ever present a credential Telnyx holds, with that exact password.
    expect(this.telnyx.passwordFor(spec.livekit.authUsername), "LiveKit presents a credential Telnyx holds").toBe(password);
  }

  async create(spec: OutboundTrunkDesiredSpec, authPassword: string) {
    this.log.push("create");
    this.check(spec, authPassword);
    const id = `ST_${++this.next}`;
    this.trunks.push({ id, ...spec.livekit, numbers: [...spec.livekit.numbers], authPassword });
    return { id };
  }

  async update(id: string, spec: OutboundTrunkDesiredSpec, authPassword: string) {
    this.log.push("update");
    this.check(spec, authPassword);
    const index = this.trunks.findIndex((entry) => entry.id === id);
    if (index < 0) throw new OutboundTrunkObjectGoneError();
    this.trunks[index] = { id, ...spec.livekit, numbers: [...spec.livekit.numbers], authPassword };
  }

  async delete(id: string) {
    this.log.push("delete");
    this.trunks = this.trunks.filter((entry) => entry.id !== id);
  }
}

describe.sequential("Telnyx outbound trunk reconciliation", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let service: OutboundTrunkBindingService;
  let telnyx: FakeTelnyx;
  let livekit: FakeLiveKit;
  let orgId: string;
  let bindingId: string;
  const accountId = "telacct_telnyx_outbound";

  const binding = async () => (await sql<Array<Record<string, any>>>`
    SELECT * FROM telephony_outbound_trunk_bindings WHERE id = ${bindingId}`)[0]!;

  async function telnyxAccount(id: string): Promise<void> {
    const der = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ apiKey: `KEY${"f".repeat(40)}`, publicKey: der.subarray(der.length - 32).toString("base64") }),
      telephonyProviderAccountSecretAad(orgId, id),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name,
        secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${id}, ${orgId}, 'telnyx', ${id}, ${id},
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 4, prepare: false });
    service = app.get(OutboundTrunkBindingService);
    const owner = await signup(app, "telnyx-outbound@example.test", "Telnyx Outbound");
    orgId = owner.body.organization.id;
    await telnyxAccount(accountId);
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_telnyx_out_1', ${orgId}, 'telnyx', '+14155554001', 'Outbound line', 'requires_setup', ${accountId})
    `;
  });

  beforeEach(() => {
    telnyx ??= new FakeTelnyx();
    livekit ??= new FakeLiveKit(telnyx);
    service.telnyxCarriers = () => telnyx;
    service.livekit = async () => livekit;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await app?.close();
  });

  it("records a Telnyx binding at Telnyx's registrar, which many bindings may share", async () => {
    const ensured = await service.ensureForAccount(orgId, accountId);
    bindingId = ensured.bindingId;
    expect(await binding()).toMatchObject({ provider_key: "telnyx", carrier_domain_name: "sip.telnyx.com", status: "pending" });
    await telnyxAccount("telacct_telnyx_outbound_2");
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_telnyx_out_2', ${orgId}, 'telnyx', '+14155554002', 'Second line', 'requires_setup', 'telacct_telnyx_outbound_2')
    `;
    const second = await service.ensureForAccount(orgId, "telacct_telnyx_outbound_2");
    expect(second.bindingId).not.toBe(bindingId);
    // The database still holds Twilio domains to their own rule.
    await expect(sql`UPDATE telephony_outbound_trunk_bindings SET carrier_domain_name = 'sip.telnyx.com'
      WHERE provider_key = 'telnyx' AND id = ${second.bindingId} AND false`).resolves.toBeDefined();
    await expect(sql`UPDATE telephony_outbound_trunk_bindings SET carrier_domain_name = 'acalys-000000000000000000000000.pstn.twilio.com'
      WHERE id = ${second.bindingId}`).rejects.toMatchObject({ code: "23514" });
  });

  it("builds the profile, then the credential, then LiveKit, recovering a lost create by adoption", async () => {
    telnyx.loseResponseOf.add("createCredential");
    expect(await service.apply(bindingId)).toMatchObject({ kind: "failed", code: "carrier_unavailable", retryable: true });
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(telnyx.profiles).toHaveLength(1);
    expect(telnyx.connections).toHaveLength(1);
    const [profile] = telnyx.profiles;
    expect(profile!.destinations.sort()).toEqual(destinationsForCallingCodes(["1"]));
    const [connection] = telnyx.connections;
    expect(connection).toMatchObject({ profileId: profile!.id, active: true, sipUriCalling: "disabled" });
    expect(connection!.userName).toMatch(/^[A-Za-z0-9]{4,32}$/);
    expect(livekit.trunks).toHaveLength(1);
    expect(livekit.trunks[0]).toMatchObject({
      address: "sip.telnyx.com", authUsername: connection!.userName,
      headers: { "X-Telnyx-Username": connection!.userName }, numbers: ["+14155554001"],
    });
    expect(await binding()).toMatchObject({
      status: "ready", carrier_trunk_sid: profile!.id, carrier_credential_list_sid: connection!.id,
      livekit_trunk_id: livekit.trunks[0]!.id, carrier_secret_generation: 1, livekit_secret_generation: 1,
    });
  });

  it("is a read-only no-op when nothing has drifted", async () => {
    telnyx.log.length = 0;
    livekit.log.length = 0;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(telnyx.log).toEqual([]);
    expect(livekit.log).toEqual([]);
  });

  it("closes a connection someone opened to inbound calls, and re-enables a disabled profile", async () => {
    telnyx.connections[0]!.sipUriCalling = "unrestricted";
    (telnyx.profiles[0] as { enabled: boolean }).enabled = false;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(telnyx.connections[0]!.sipUriCalling).toBe("disabled");
    expect(telnyx.profiles[0]!.enabled).toBe(true);
  });

  it("follows the organization's allowed countries into the carrier's own list", async () => {
    await upsertOutboundCallingPolicy(app.get(Database).db, { orgId, updatedBy: "operator", allowedCountryCodes: ["1", "44"] });
    const jobs = await sql`SELECT kind FROM durable_jobs WHERE payload->>'bindingId' = ${bindingId} AND state = 'pending'`;
    expect(jobs.map((job) => job.kind)).toContain("telephony.outbound_trunk.apply");
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(telnyx.profiles[0]!.destinations.sort()).toEqual(destinationsForCallingCodes(["1", "44"]));
  });

  it("rotates without a gap: the next connection beside the current, LiveKit moved, then the old one gone", async () => {
    const before = telnyx.connections[0]!;
    expect(await service.rotateSecret(bindingId)).toEqual({ secretGeneration: 2 });
    telnyx.log.length = 0;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(telnyx.connections).toHaveLength(1);
    const after = telnyx.connections[0]!;
    expect(after.userName).not.toBe(before.userName);
    expect(after.name).toMatch(/:g2$/);
    expect(livekit.trunks[0]!.authUsername).toBe(after.userName);
    expect(livekit.trunks[0]!.headers).toEqual({ "X-Telnyx-Username": after.userName });
    // Created before LiveKit moved (LiveKit's own check proves it held), deleted after.
    expect(telnyx.log).toEqual([`createCredential:${after.userName}`, "deleteCredential"]);
    expect(await binding()).toMatchObject({ secret_generation: 2, carrier_secret_generation: 2, livekit_secret_generation: 2 });
  });

  it("tears everything down, LiveKit first, and erases the credential", async () => {
    await service.requestDeprovision(bindingId);
    expect(await service.apply(bindingId)).toEqual({ kind: "deleted", bindingId });
    expect(livekit.trunks).toEqual([]);
    expect(telnyx.connections.filter((entry) => entry.name.includes(bindingId))).toEqual([]);
    expect(telnyx.profiles.filter((entry) => entry.name.includes(bindingId))).toEqual([]);
    expect(await binding()).toMatchObject({ status: "deleted", sip_password_ciphertext: null });
  });
});
