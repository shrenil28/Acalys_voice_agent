import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { OutboundTrunkBindingService } from "../../src/modules/telephony/outbound/outbound-trunk-binding.service.js";
import {
  OutboundTrunkObjectGoneError,
  OutboundTrunkRefusedError,
  OutboundTrunkUnavailableError,
  type CarrierSipTerminationPort,
  type LiveKitOutboundTrunkPort,
} from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import {
  outboundCredentialUsername,
  type OutboundTrunkDesiredSpec,
} from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";
import { TelephonyMaintenanceConsumer } from "../../src/modules/telephony/telephony-maintenance.consumer.js";

/** An in-memory carrier account with fault injection and a write log. */
class FakeCarrier implements CarrierSipTerminationPort {
  trunks: Array<{ sid: string; friendlyName: string; domainName: string; transferMode: string; lists: string[] }> = [];
  lists: Array<{ sid: string; friendlyName: string; credentials: Array<{ username: string; password: string }> }> = [];
  log: string[] = [];
  /** Apply the write, then throw: the response was lost. */
  loseResponseOf = new Set<string>();
  refuse = new Set<string>();
  private next = 0;

  private write(name: string): void {
    this.log.push(name);
    if (this.refuse.has(name)) throw new OutboundTrunkRefusedError("carrier_permission_denied");
  }

  private settle(name: string): void {
    if (this.loseResponseOf.delete(name)) throw new OutboundTrunkUnavailableError("carrier");
  }

  async observe(names: { trunkFriendlyName: string; credentialListFriendlyName: string }) {
    const trunk = this.trunks.find((entry) => entry.friendlyName === names.trunkFriendlyName);
    const list = this.lists.find((entry) => entry.friendlyName === names.credentialListFriendlyName);
    return {
      trunk: trunk
        ? {
          sid: trunk.sid, friendlyName: trunk.friendlyName, domainName: trunk.domainName,
          credentialListSids: [...trunk.lists], transferMode: trunk.transferMode,
        }
        : null,
      credentialList: list
        ? { sid: list.sid, friendlyName: list.friendlyName, usernames: list.credentials.map((entry) => entry.username) }
        : null,
    };
  }

  async setTrunkTransferMode(trunkSid: string, transferMode: string) {
    this.write("setTrunkTransferMode");
    this.trunks.find((entry) => entry.sid === trunkSid)!.transferMode = transferMode;
  }

  async createTrunk(input: { friendlyName: string; domainName: string; transferMode: string }) {
    this.write("createTrunk");
    const sid = `TK${++this.next}`;
    this.trunks.push({ sid, ...input, lists: [] });
    this.settle("createTrunk");
    return { sid };
  }

  async createCredentialList(friendlyName: string) {
    this.write("createCredentialList");
    const sid = `CL${++this.next}`;
    this.lists.push({ sid, friendlyName, credentials: [] });
    this.settle("createCredentialList");
    return { sid };
  }

  async addCredential(listSid: string, username: string, password: string) {
    this.write(`addCredential:${username}`);
    this.lists.find((entry) => entry.sid === listSid)!.credentials.push({ username, password });
  }

  async removeCredential(listSid: string, username: string) {
    this.write(`removeCredential:${username}`);
    const list = this.lists.find((entry) => entry.sid === listSid)!;
    list.credentials = list.credentials.filter((entry) => entry.username !== username);
  }

  async attachCredentialList(trunkSid: string, listSid: string) {
    this.write("attachCredentialList");
    this.trunks.find((entry) => entry.sid === trunkSid)!.lists.push(listSid);
  }

  async deleteTrunk(sid: string) {
    this.write("deleteTrunk");
    this.trunks = this.trunks.filter((entry) => entry.sid !== sid);
  }

  async deleteCredentialList(sid: string) {
    this.write("deleteCredentialList");
    this.lists = this.lists.filter((entry) => entry.sid !== sid);
    for (const trunk of this.trunks) trunk.lists = trunk.lists.filter((entry) => entry !== sid);
  }

  passwordFor(username: string): string | undefined {
    return this.lists.flatMap((entry) => entry.credentials).find((entry) => entry.username === username)?.password;
  }
}

class FakeLiveKit implements LiveKitOutboundTrunkPort {
  trunks: Array<{
    id: string; name: string; metadata: string; address: string; transport: string;
    numbers: string[]; authUsername: string; authPassword: string;
  }> = [];
  log: string[] = [];
  loseResponseOf = new Set<string>();
  /** Snapshot of carrier usernames at each LiveKit credential change, to prove rotation order. */
  constructor(private readonly carrier: FakeCarrier) {}
  carrierUsernamesAtUpdate: string[][] = [];
  private next = 0;

  async observe(bindingId: string) {
    const owned = this.trunks.filter((entry) => entry.metadata.includes(bindingId));
    if (owned.length > 1) {
      const { OutboundTrunkAmbiguityError } = await import("../../src/modules/telephony/outbound/outbound-trunk.port.js");
      throw new OutboundTrunkAmbiguityError("duplicate");
    }
    const trunk = owned[0];
    return trunk ? { ...trunk, numbers: [...trunk.numbers] } : null;
  }

  private record(spec: OutboundTrunkDesiredSpec): void {
    this.carrierUsernamesAtUpdate.push(this.carrier.lists.flatMap((entry) => entry.credentials.map((c) => c.username)));
    expect(this.carrier.passwordFor(spec.livekit.authUsername), "LiveKit never presents a credential the carrier lacks")
      .toBeDefined();
  }

  async create(spec: OutboundTrunkDesiredSpec, authPassword: string) {
    this.log.push("create");
    this.record(spec);
    const id = `ST_${++this.next}`;
    this.trunks.push({ id, ...spec.livekit, numbers: [...spec.livekit.numbers], authPassword });
    if (this.loseResponseOf.delete("create")) throw new OutboundTrunkUnavailableError("livekit");
    return { id };
  }

  async update(id: string, spec: OutboundTrunkDesiredSpec, authPassword: string) {
    this.log.push("update");
    this.record(spec);
    const index = this.trunks.findIndex((entry) => entry.id === id);
    if (index < 0) throw new OutboundTrunkObjectGoneError();
    this.trunks[index] = { id, ...spec.livekit, numbers: [...spec.livekit.numbers], authPassword };
  }

  async delete(id: string) {
    this.log.push("delete");
    this.trunks = this.trunks.filter((entry) => entry.id !== id);
  }
}

describe.sequential("outbound trunk reconciliation", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let service: OutboundTrunkBindingService;
  let carrier: FakeCarrier;
  let livekit: FakeLiveKit;
  let cookie: string;
  let orgId: string;
  const accountId = "telacct_outbound_reconcile";
  let bindingId: string;

  const binding = async () => (await sql<Array<Record<string, any>>>`
    SELECT * FROM telephony_outbound_trunk_bindings WHERE id = ${bindingId}`)[0]!;

  async function addNumber(id: string, number: string): Promise<void> {
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES (${id}, ${orgId}, 'twilio', ${number}, 'Outbound line', 'requires_setup', ${accountId})
    `;
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 4, prepare: false });
    service = app.get(OutboundTrunkBindingService);
    const owner = await signup(app, "outbound-reconcile@example.test", "Outbound Reconcile");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    const encryption = app.get(EncryptionService);
    const sealed = encryption.encrypt(
      JSON.stringify({ accountSid: `AC${"e".repeat(32)}`, authToken: "carrier-token" }),
      telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name,
        secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'twilio', 'Outbound', 'outbound',
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
  });

  beforeEach(() => {
    carrier ??= new FakeCarrier();
    livekit ??= new FakeLiveKit(carrier);
    service.carriers = () => carrier;
    service.livekit = async () => livekit;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await app?.close();
  });

  it("refuses to create a path with no caller ID, then records intent and one apply job locally", async () => {
    await expect(service.ensureForAccount(orgId, accountId)).rejects.toMatchObject({
      code: "TELEPHONY_OUTBOUND_TRUNK_NO_CALLER_NUMBER",
    });
    await addNumber("pn_outbound_1", "+14155553001");
    const ensured = await service.ensureForAccount(orgId, accountId);
    expect(ensured.created).toBe(true);
    bindingId = ensured.bindingId;
    expect(await service.ensureForAccount(orgId, accountId)).toEqual({ bindingId, created: false });
    expect(carrier.log).toEqual([]);
    const jobs = await sql`SELECT kind FROM durable_jobs WHERE payload->>'bindingId' = ${bindingId}`;
    expect(jobs.map((row) => row.kind)).toEqual(["telephony.outbound_trunk.apply"]);
  });

  it("recovers a create whose response was lost by adopting it, never duplicating", async () => {
    carrier.loseResponseOf.add("createTrunk");
    const first = await service.apply(bindingId);
    expect(first).toMatchObject({ kind: "failed", code: "carrier_unavailable", retryable: true });
    expect(carrier.trunks).toHaveLength(1);

    livekit.loseResponseOf.add("create");
    const second = await service.apply(bindingId);
    expect(second).toMatchObject({ kind: "failed", code: "livekit_unavailable", retryable: true });

    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(carrier.trunks).toHaveLength(1);
    expect(carrier.lists).toHaveLength(1);
    expect(livekit.trunks).toHaveLength(1);
    expect(carrier.log.filter((entry) => entry === "createTrunk")).toHaveLength(1);
    expect(livekit.log.filter((entry) => entry === "create")).toHaveLength(1);

    const row = await binding();
    expect(row).toMatchObject({
      status: "ready", failure_code: null, carrier_secret_generation: 1, livekit_secret_generation: 1,
      carrier_trunk_sid: carrier.trunks[0]!.sid, livekit_trunk_id: livekit.trunks[0]!.id,
    });
    expect(row.observed_revision).toBe(row.desired_revision);
    const trunk = livekit.trunks[0]!;
    expect(trunk).toMatchObject({ address: row.carrier_domain_name, transport: "tcp", numbers: ["+14155553001"] });
    expect(carrier.passwordFor(trunk.authUsername)).toBe(trunk.authPassword);
    expect(carrier.trunks[0]!.lists).toEqual([carrier.lists[0]!.sid]);
  });

  it("observes a converged binding without writing anything", async () => {
    const before = [carrier.log.length, livekit.log.length];
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect([carrier.log.length, livekit.log.length]).toEqual(before);
  });

  it("repairs drift and follows the account's caller IDs", async () => {
    livekit.trunks[0]!.address = "somewhere-else.example";
    await addNumber("pn_outbound_2", "+14155553002");
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(livekit.trunks[0]).toMatchObject({ numbers: ["+14155553001", "+14155553002"] });
    expect(livekit.trunks[0]!.address).toBe((await binding()).carrier_domain_name);
  });

  it("lets the carrier honour a transfer's REFER, and restores that if the trunk is changed", async () => {
    expect(carrier.trunks[0]!.transferMode).toBe("enable-all");
    carrier.trunks[0]!.transferMode = "disable-all";
    carrier.log.length = 0;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(carrier.log).toContain("setTrunkTransferMode");
    expect(carrier.log.filter((entry) => entry.startsWith("create"))).toEqual([]);
    expect(carrier.trunks[0]!.transferMode).toBe("enable-all");
  });

  it("rotates without a moment where LiveKit presents a credential the carrier has forgotten", async () => {
    const oldUsername = outboundCredentialUsername(bindingId, 1);
    const newUsername = outboundCredentialUsername(bindingId, 2);
    expect(await service.rotateSecret(bindingId)).toEqual({ secretGeneration: 2 });
    expect((await binding()).status).toBe("provisioning");
    livekit.carrierUsernamesAtUpdate = [];
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    // At the moment LiveKit switched, the carrier held BOTH generations...
    expect(livekit.carrierUsernamesAtUpdate).toEqual([[oldUsername, newUsername]]);
    // ...and only afterwards was the old one removed.
    const order = carrier.log.slice(carrier.log.indexOf(`addCredential:${newUsername}`));
    expect(order).toContain(`removeCredential:${oldUsername}`);
    expect(carrier.lists[0]!.credentials.map((entry) => entry.username)).toEqual([newUsername]);
    expect(livekit.trunks[0]).toMatchObject({ authUsername: newUsername });
    expect(carrier.passwordFor(newUsername)).toBe(livekit.trunks[0]!.authPassword);
    expect(await binding()).toMatchObject({ secret_generation: 2, carrier_secret_generation: 2, livekit_secret_generation: 2 });
  });

  it("stops for a person on refusal or ambiguity instead of retrying", async () => {
    livekit.trunks.push({ ...livekit.trunks[0]!, id: "ST_duplicate" });
    expect(await service.apply(bindingId)).toMatchObject({ kind: "failed", code: "outbound_trunk_ambiguous", retryable: false });
    expect((await binding()).status).toBe("failed");
    livekit.trunks = livekit.trunks.filter((entry) => entry.id !== "ST_duplicate");

    carrier.lists[0]!.credentials = [];
    carrier.refuse.add(`addCredential:${outboundCredentialUsername(bindingId, 2)}`);
    expect(await service.apply(bindingId)).toMatchObject({
      kind: "failed", code: "carrier_permission_denied", retryable: false,
    });
    carrier.refuse.clear();
    // Fixed at the carrier: the next pass heals on its own.
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
  });

  it("runs from durable jobs on the telephony worker", async () => {
    await service.rotateSecret(bindingId);
    const pending = () => sql`
      SELECT count(*)::int AS n FROM durable_jobs
       WHERE payload->>'bindingId' = ${bindingId} AND state NOT IN ('succeeded', 'dead_letter')`;
    // One job per kind per tick; earlier cases left their own jobs queued. Drain them all.
    for (let tick = 0; tick < 10 && (await pending())[0]!.n > 0; tick += 1) {
      await app.get(TelephonyMaintenanceConsumer).runOnce("outbound-trunk-worker");
    }
    expect((await pending())[0]!.n).toBe(0);
    expect(await binding()).toMatchObject({ status: "ready", secret_generation: 3, livekit_secret_generation: 3 });
    const states = await sql`SELECT DISTINCT state FROM durable_jobs WHERE payload->>'bindingId' = ${bindingId}`;
    expect(states.map((row) => row.state)).toEqual(["succeeded"]);
  });

  it("refuses account deletion while it still owns the path", async () => {
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "DELETE", url: `/dashboard/v1/telephony/provider-accounts/${accountId}`, headers: { cookie },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("TELEPHONY_PROVIDER_ACCOUNT_IN_USE");
  });

  it("tears both halves down when the last caller ID goes, then erases the credential", async () => {
    await sql`UPDATE phone_numbers
                 SET deleted_at = clock_timestamp(), deletion_requested_at = clock_timestamp(), revision = revision + 1
               WHERE org_id = ${orgId}`;
    expect(await service.apply(bindingId)).toEqual({ kind: "deleted", bindingId });
    expect(carrier.trunks).toEqual([]);
    expect(carrier.lists).toEqual([]);
    expect(livekit.trunks).toEqual([]);
    expect(livekit.log.indexOf("delete")).toBeGreaterThanOrEqual(0);
    expect(await binding()).toMatchObject({
      status: "deleted", sip_password_ciphertext: null, sip_password_key_version: null,
    });
    expect((await binding()).deprovision_requested_at).not.toBeNull();
    expect(await service.apply(bindingId)).toEqual({ kind: "absent" });
  });
});
