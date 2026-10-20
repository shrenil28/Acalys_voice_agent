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
  type PlivoTerminationPort,
} from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import { isValidPlivoSipPassword, type OutboundTrunkDesiredSpec } from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";

/** An in-memory Zentrunk: credentials and outbound trunks, each trunk with its own domain. */
class FakePlivo implements PlivoTerminationPort {
  trunks: Array<{ id: string; name: string; domain: string; enabled: boolean; direction: string; credentialId: string | null }> = [];
  credentials: Array<{ id: string; name: string; username: string; password: string }> = [];
  log: string[] = [];
  loseResponseOf = new Set<string>();
  private next = 100;

  async listTrunks(prefix: string) {
    return this.trunks.filter((entry) => entry.name.startsWith(prefix)).map((entry) => ({ ...entry }));
  }

  async createTrunk(input: { name: string; credentialId: string }) {
    this.log.push("createTrunk");
    const id = String(++this.next);
    this.trunks.push({ id, name: input.name, domain: `${id}.zt.plivo.com`, enabled: true, direction: "outbound", credentialId: input.credentialId });
    if (this.loseResponseOf.delete("createTrunk")) throw new OutboundTrunkUnavailableError("carrier");
    return { id };
  }

  async repairTrunk(id: string, input: { credentialId: string }) {
    this.log.push("repairTrunk");
    Object.assign(this.trunks.find((entry) => entry.id === id)!, { enabled: true, direction: "outbound", credentialId: input.credentialId });
  }

  async deleteTrunk(id: string) {
    this.log.push("deleteTrunk");
    this.trunks = this.trunks.filter((entry) => entry.id !== id);
  }

  async listCredentials(prefix: string) {
    return this.credentials.filter((entry) => entry.name.startsWith(prefix)).map(({ password: _password, ...rest }) => ({ ...rest }));
  }

  async createCredential(input: { name: string; username: string; password: string }) {
    this.log.push("createCredential");
    expect(isValidPlivoSipPassword(input.password), "Plivo accepts the password").toBe(true);
    expect(input.username).toMatch(/^[A-Za-z0-9]{5,20}$/);
    const id = `cred-${++this.next}`;
    this.credentials.push({ id, ...input });
    return { id };
  }

  async setCredentialPassword(id: string, password: string) {
    this.log.push("setCredentialPassword");
    this.credentials.find((entry) => entry.id === id)!.password = password;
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

  constructor(private readonly plivo: FakePlivo) {}

  async observe(bindingId: string) {
    const trunk = this.trunks.find((entry) => entry.metadata.includes(bindingId));
    return trunk ? { ...trunk, numbers: [...trunk.numbers], headers: { ...trunk.headers } } : null;
  }

  /** LiveKit only ever dials a trunk that exists, with the credential that trunk authenticates. */
  private check(spec: OutboundTrunkDesiredSpec, password: string): void {
    const trunk = this.plivo.trunks.find((entry) => entry.domain === spec.livekit.address);
    expect(trunk, "LiveKit dials an existing Zentrunk domain").toBeDefined();
    const credential = this.plivo.credentials.find((entry) => entry.id === trunk!.credentialId);
    expect(credential?.username).toBe(spec.livekit.authUsername);
    expect(credential?.password).toBe(password);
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

describe.sequential("Plivo outbound trunk reconciliation", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let service: OutboundTrunkBindingService;
  let plivo: FakePlivo;
  let livekit: FakeLiveKit;
  let orgId: string;
  let bindingId: string;
  const accountId = "telacct_plivo_outbound";

  const binding = async () => (await sql<Array<Record<string, any>>>`
    SELECT * FROM telephony_outbound_trunk_bindings WHERE id = ${bindingId}`)[0]!;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 4, prepare: false });
    service = app.get(OutboundTrunkBindingService);
    const owner = await signup(app, "plivo-outbound@example.test", "Plivo Outbound");
    orgId = owner.body.organization.id;
    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ authId: "MA2025RK4E639VJFZAGV", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" }),
      telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'plivo', 'Plivo', 'plivo', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_plivo_out', ${orgId}, 'plivo', '+918012345670', 'Outbound line', 'requires_setup', ${accountId})
    `;
  });

  beforeEach(() => {
    plivo ??= new FakePlivo();
    livekit ??= new FakeLiveKit(plivo);
    service.plivoCarriers = () => plivo;
    service.livekit = async () => livekit;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await app?.close();
  });

  it("records a Plivo binding under Plivo's domain marker, with a password Plivo accepts", async () => {
    bindingId = (await service.ensureForAccount(orgId, accountId)).bindingId;
    expect(await binding()).toMatchObject({ provider_key: "plivo", carrier_domain_name: "zt.plivo.com", status: "pending" });
  });

  it("builds the credential, its trunk, then LiveKit on that trunk's own domain, adopting a lost create", async () => {
    plivo.loseResponseOf.add("createTrunk");
    expect(await service.apply(bindingId)).toMatchObject({ kind: "failed", code: "carrier_unavailable", retryable: true });
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(plivo.trunks).toHaveLength(1);
    expect(plivo.credentials).toHaveLength(1);
    const [trunk] = plivo.trunks;
    expect(livekit.trunks[0]).toMatchObject({ address: trunk!.domain, authUsername: plivo.credentials[0]!.username, numbers: ["+918012345670"] });
    expect(await binding()).toMatchObject({
      status: "ready", carrier_trunk_sid: trunk!.id, carrier_credential_list_sid: plivo.credentials[0]!.id,
      carrier_secret_generation: 1, livekit_secret_generation: 1,
    });
  });

  it("is a read-only no-op when nothing has drifted, and re-enables a trunk someone disabled", async () => {
    plivo.log.length = 0;
    livekit.log.length = 0;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect([...plivo.log, ...livekit.log]).toEqual([]);
    plivo.trunks[0]!.enabled = false;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(plivo.trunks[0]!.enabled).toBe(true);
  });

  it("rotates without a gap: a new pair beside the current, LiveKit moved to its domain, the old pair gone", async () => {
    const before = { trunk: plivo.trunks[0]!, credential: plivo.credentials[0]! };
    await service.rotateSecret(bindingId);
    plivo.log.length = 0;
    expect(await service.apply(bindingId)).toEqual({ kind: "ready", bindingId });
    expect(plivo.trunks).toHaveLength(1);
    expect(plivo.credentials).toHaveLength(1);
    expect(plivo.trunks[0]!.domain).not.toBe(before.trunk.domain);
    expect(plivo.credentials[0]!.username).not.toBe(before.credential.username);
    expect(livekit.trunks[0]!.address).toBe(plivo.trunks[0]!.domain);
    expect(plivo.log).toEqual(["createCredential", "createTrunk", "deleteTrunk", "deleteCredential"]);
  });

  it("tears it all down, LiveKit first, and erases the credential", async () => {
    await service.requestDeprovision(bindingId);
    expect(await service.apply(bindingId)).toEqual({ kind: "deleted", bindingId });
    expect(livekit.trunks).toEqual([]);
    expect(plivo.trunks).toEqual([]);
    expect(plivo.credentials).toEqual([]);
    expect(await binding()).toMatchObject({ status: "deleted", sip_password_ciphertext: null });
  });
});
