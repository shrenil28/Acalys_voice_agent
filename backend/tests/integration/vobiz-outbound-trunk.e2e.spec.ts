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
  OutboundTrunkUnavailableError,
  type LiveKitOutboundTrunkPort,
  type VobizTerminationPort,
} from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import type { OutboundTrunkDesiredSpec } from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";

/** An in-memory Vobiz account: trunks with their own domains, and account-scoped credentials. */
class FakeVobiz implements VobizTerminationPort {
  trunks: Array<{ id: string; name: string; domain: string; enabled: boolean; direction: string }> = [];
  credentials: Array<{ id: string; username: string; password: string; enabled: boolean }> = [];
  log: string[] = [];
  loseResponseOf = new Set<string>();
  private next = 100;

  async findTrunk(name: string) {
    const found = this.trunks.filter((entry) => entry.name === name);
    return found[0] ? { ...found[0] } : null;
  }

  async createTrunk(input: { name: string }) {
    this.log.push("createTrunk");
    const id = `trunk-${++this.next}`;
    this.trunks.push({ id, name: input.name, domain: `${id}.sip.vobiz.ai`, enabled: true, direction: "outbound" });
    if (this.loseResponseOf.delete("createTrunk")) throw new OutboundTrunkUnavailableError("carrier");
    return { id };
  }

  async repairTrunk(id: string) {
    this.log.push("repairTrunk");
    this.trunks.find((entry) => entry.id === id)!.enabled = true;
  }

  async deleteTrunk(id: string) {
    this.log.push("deleteTrunk");
    this.trunks = this.trunks.filter((entry) => entry.id !== id);
  }

  async listCredentials(prefix: string) {
    return this.credentials.filter((entry) => entry.username.startsWith(prefix)).map(({ password: _password, ...rest }) => ({ ...rest }));
  }

  async createCredential(input: { username: string; password: string }) {
    this.log.push("createCredential");
    expect(input.username).toMatch(/^[A-Za-z0-9]+$/);
    expect(input.password.length).toBeGreaterThanOrEqual(8);
    if (this.credentials.some((entry) => entry.username === input.username)) throw new Error("409 username taken");
    const id = `cred-${++this.next}`;
    this.credentials.push({ id, ...input, enabled: true });
    if (this.loseResponseOf.delete("createCredential")) throw new OutboundTrunkUnavailableError("carrier");
    return { id };
  }

  async setCredentialPassword(id: string, password: string) {
    this.log.push("setCredentialPassword");
    Object.assign(this.credentials.find((entry) => entry.id === id)!, { password, enabled: true });
  }

  async deleteCredential(id: string) {
    this.log.push("deleteCredential");
    this.credentials = this.credentials.filter((entry) => entry.id !== id);
  }
}

class FakeLiveKit implements LiveKitOutboundTrunkPort {
  trunks: Array<OutboundTrunkDesiredSpec["livekit"] & { id: string; authPassword: string }> = [];
  log: string[] = [];
  private next = 0;

  constructor(private readonly vobiz: FakeVobiz) {}

  async observe(bindingId: string) {
    const trunk = this.trunks.find((entry) => entry.metadata.includes(bindingId));
    return trunk ? { ...trunk, numbers: [...trunk.numbers], headers: { ...trunk.headers } } : null;
  }

  /** LiveKit only ever dials an existing trunk, presenting a credential Vobiz holds and has enabled. */
  private check(spec: OutboundTrunkDesiredSpec, password: string): void {
    expect(this.vobiz.trunks.some((entry) => entry.domain === spec.livekit.address && entry.enabled), "LiveKit dials an enabled Vobiz trunk").toBe(true);
    const credential = this.vobiz.credentials.find((entry) => entry.username === spec.livekit.authUsername);
    expect(credential, "the credential exists in the account").toBeDefined();
    expect(credential!.enabled).toBe(true);
    expect(credential!.password).toBe(password);
    expect(spec.livekit.transport).toBe("udp");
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

describe.sequential("Vobiz outbound trunk reconciliation", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let service: OutboundTrunkBindingService;
  let vobiz: FakeVobiz;
  let livekit: FakeLiveKit;
  let orgId: string;
  let bindingId: string;
  const accountId = "telacct_vobiz_outbound";

  const binding = async () => (await sql<Array<Record<string, any>>>`
    SELECT * FROM telephony_outbound_trunk_bindings WHERE id = ${bindingId}`)[0]!;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 4, prepare: false });
    service = app.get(OutboundTrunkBindingService);
    const owner = await signup(app, "vobiz-outbound@example.test", "Vobiz Outbound");
    orgId = owner.body.organization.id;
    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ authId: "MA_PU0XU668", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" }),
      telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'vobiz', 'Vobiz', 'vobiz', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_vobiz_out', ${orgId}, 'vobiz', '+918012345670', 'Outbound line', 'requires_setup', ${accountId})
    `;
  });

  beforeEach(() => {
    vobiz ??= new FakeVobiz();
    livekit ??= new FakeLiveKit(vobiz);
    service.vobizCarriers = () => vobiz;
    service.livekit = async () => livekit;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await app?.close();
  });

  it("records a Vobiz binding under Vobiz's domain marker", async () => {
    bindingId = (await service.ensureForAccount(orgId, accountId)).bindingId;
    expect(await binding()).toMatchObject({ provider_key: "vobiz", carrier_domain_name: "sip.vobiz.ai", status: "pending" });
  });

  it("builds the credential and the trunk, then LiveKit on the trunk's own domain, adopting lost creates", async () => {
    vobiz.loseResponseOf.add("createCredential");
    expect(await service.apply(bindingId)).toMatchObject({ kind: "failed", code: "carrier_unavailable", retryable: true });
    vobiz.loseResponseOf.add("createTrunk");
    expect(await service.apply(bindingId)).toMatchObject({ kind: "failed", code: "carrier_unavailable", retryable: true });
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(vobiz.trunks).toHaveLength(1);
    expect(vobiz.credentials).toHaveLength(1);
    // The adopted credential is re-given its password (Vobiz never returns one) on every pass until
    // a pass completes and records the generation: the pass that lost the trunk, and the last.
    expect(vobiz.log.filter((entry) => entry === "setCredentialPassword")).toHaveLength(2);
    expect(livekit.trunks[0]).toMatchObject({
      address: vobiz.trunks[0]!.domain, authUsername: vobiz.credentials[0]!.username, numbers: ["+918012345670"], transport: "udp",
    });
    expect(await binding()).toMatchObject({
      status: "ready", carrier_trunk_sid: vobiz.trunks[0]!.id, carrier_credential_list_sid: vobiz.credentials[0]!.id,
      carrier_secret_generation: 1, livekit_secret_generation: 1,
    });
  });

  it("is a read-only no-op when nothing has drifted, and repairs a disabled trunk or credential", async () => {
    vobiz.log.length = 0;
    livekit.log.length = 0;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect([...vobiz.log, ...livekit.log]).toEqual([]);
    vobiz.trunks[0]!.enabled = false;
    vobiz.credentials[0]!.enabled = false;
    await sql`UPDATE telephony_outbound_trunk_bindings SET status = 'degraded', failure_code = 'drift:carrier_trunk_disabled' WHERE id = ${bindingId}`;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(vobiz.trunks[0]!.enabled).toBe(true);
    expect(vobiz.credentials[0]!.enabled).toBe(true);
  });

  it("leaves the customer's own credentials alone", async () => {
    vobiz.credentials.push({ id: "cred-customer", username: "office_phone_01", password: "theirs-123", enabled: true });
    await service.rotateSecret(bindingId);
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(vobiz.credentials.find((entry) => entry.id === "cred-customer")).toMatchObject({ password: "theirs-123" });
  });

  it("rotates without a gap: the new credential beside the old, LiveKit moved onto it, the old one gone, the trunk kept", async () => {
    const before = { trunk: vobiz.trunks[0]!, credential: vobiz.credentials.find((entry) => entry.username.startsWith("acx"))! };
    await service.rotateSecret(bindingId);
    vobiz.log.length = 0;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    const owned = vobiz.credentials.filter((entry) => entry.username.startsWith("acx"));
    expect(owned).toHaveLength(1);
    expect(owned[0]!.username).not.toBe(before.credential.username);
    expect(vobiz.trunks).toEqual([before.trunk]);
    expect(livekit.trunks[0]!.authUsername).toBe(owned[0]!.username);
    expect(vobiz.log).toEqual(["createCredential", "deleteCredential"]);
  });

  it("tears it all down, LiveKit first, and erases the password", async () => {
    await service.requestDeprovision(bindingId);
    expect(await service.apply(bindingId)).toEqual({ kind: "deleted", bindingId });
    expect(livekit.trunks).toEqual([]);
    expect(vobiz.trunks).toEqual([]);
    expect(vobiz.credentials.map((entry) => entry.id)).toEqual(["cred-customer"]);
    expect(await binding()).toMatchObject({ status: "deleted", sip_password_ciphertext: null });
  });
});
