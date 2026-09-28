import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { LiveKitSipAdminFactory } from "../../src/modules/telephony/livekit-sip-admin.factory.js";
import type { LiveKitSipAdminPort } from "../../src/modules/telephony/livekit-sip-admin.port.js";
import { ownsSipObject, type LiveKitSipDesiredSpec, type LiveKitSipObservation } from "../../src/modules/telephony/livekit-sip-spec.js";
import {
  carrierTrustKey,
  LiveKitSipIpTrunkService,
  trustedAddresses,
} from "../../src/modules/telephony/livekit-sip-ip-trunk.service.js";
import { telephonyProviderSpec } from "../../src/modules/telephony/providers/telephony-provider-specs.js";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Trunk = Mutable<NonNullable<LiveKitSipObservation["trunk"]>> & { password: string };
type Rule = Mutable<NonNullable<LiveKitSipObservation["dispatchRule"]>>;

/** One LiveKit project's SIP objects, found by ownership claim like the real adapter. */
class FakeSip implements LiveKitSipAdminPort {
  trunks: Trunk[] = [];
  rules: Rule[] = [];
  log: string[] = [];
  private next = 0;

  async observe(ownerId: string): Promise<LiveKitSipObservation> {
    const trunk = this.trunks.find((entry) => ownsSipObject(entry.metadata, ownerId)) ?? null;
    const rule = this.rules.find((entry) => ownsSipObject(entry.metadata, ownerId)) ?? null;
    return { trunk: trunk ? { ...trunk } : null, dispatchRule: rule ? { ...rule, trunkIds: [...rule.trunkIds] } : null };
  }

  async createInboundTrunk(spec: LiveKitSipDesiredSpec, authPassword: string) {
    this.log.push("createTrunk");
    const id = `ST_${++this.next}`;
    this.trunks.push({
      id, name: spec.trunk.name, metadata: spec.trunk.metadata, numbers: [...spec.trunk.numbers],
      allowedAddresses: [...spec.trunk.allowedAddresses], authUsername: spec.trunk.authUsername, password: authPassword,
    });
    return { trunkId: id };
  }

  async updateInboundTrunk(trunkId: string, spec: LiveKitSipDesiredSpec, authPassword: string) {
    this.log.push("updateTrunk");
    Object.assign(this.trunks.find((entry) => entry.id === trunkId)!, {
      name: spec.trunk.name, allowedAddresses: [...spec.trunk.allowedAddresses], authUsername: spec.trunk.authUsername, password: authPassword,
    });
  }

  async deleteInboundTrunk(trunkId: string) {
    this.log.push("deleteTrunk");
    this.trunks = this.trunks.filter((entry) => entry.id !== trunkId);
  }

  async createDispatchRule(spec: LiveKitSipDesiredSpec, trunkId: string) {
    this.log.push("createRule");
    const id = `SDR_${++this.next}`;
    this.rules.push({
      id, name: spec.dispatchRule.name, metadata: spec.dispatchRule.metadata, type: "callee", roomPrefix: "",
      randomize: false, trunkIds: [trunkId], hidePhoneNumber: spec.dispatchRule.hidePhoneNumber,
      agentName: spec.dispatchRule.agentName, agentDeployment: spec.dispatchRule.agentDeployment,
    });
    return { dispatchRuleId: id };
  }

  async deleteDispatchRule(dispatchRuleId: string) {
    this.log.push("deleteRule");
    this.rules = this.rules.filter((entry) => entry.id !== dispatchRuleId);
  }
}

describe.sequential("address-trusted LiveKit inbound trunks", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let service: LiveKitSipIpTrunkService;
  let sip: FakeSip;
  let ipTrunkId: string;
  const bindingId = "lksip_ip_fixture";
  const trustKey = carrierTrustKey("vobiz");

  const row = async () => (await sql<Array<Record<string, any>>>`SELECT * FROM livekit_sip_ip_trunks WHERE id = ${ipTrunkId}`)[0]!;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    service = app.get(LiveKitSipIpTrunkService);
    await sql`
      INSERT INTO livekit_sip_bindings (
        id, org_id, project_source, project_credential_id, project_server_url,
        sip_endpoint_host, sip_username, sip_password_ciphertext, sip_password_iv,
        sip_password_tag, sip_password_key_version, desired_revision,
        remote_inbound_trunk_id, remote_dispatch_rule_id, observed_revision,
        secret_generation, remote_secret_generation, status
      ) VALUES (
        ${bindingId}, NULL, 'platform', NULL, 'wss://platform.livekit.cloud',
        'platform.sip.livekit.cloud', 'acalys-ip-fixture', 'c', 'i', 't', 1,
        'fixture-revision', 'ST_binding', 'SDR_binding', 'fixture-revision', 1, 1, 'ready'
      )
    `;
  });

  beforeEach(() => {
    sip ??= new FakeSip();
    // The binding's own digest trunk already lives in the project.
    if (!sip.trunks.some((entry) => entry.id === "ST_binding")) {
      sip.trunks.push({
        id: "ST_binding", name: "acalys-inbound-binding", metadata: JSON.stringify({ owner: "acalys", purpose: "inbound-telephony", bindingId }),
        numbers: [], allowedAddresses: [], authUsername: "acalys-binding", password: "secret",
      });
    }
    (app.get(LiveKitSipAdminFactory) as unknown as Record<string, unknown>).forBinding = async () => sip;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("trusts exactly the addresses the carrier publishes", () => {
    expect(trustedAddresses(trustKey)).toEqual(telephonyProviderSpec("vobiz")!.inboundSignalling!.addresses);
    expect(trustedAddresses("carrier:twilio")).toBeNull();
    expect(trustedAddresses("carrier:nobody")).toBeNull();
  });

  it("creates a password-less trunk limited to those addresses, with its own rule into the rooms", async () => {
    ipTrunkId = (await service.ensure(bindingId, trustKey)).ipTrunkId;
    expect(await service.ensure(bindingId, trustKey)).toEqual({ ipTrunkId, created: false });
    expect(await service.isReady(bindingId, trustKey)).toBe(false);
    expect(await service.apply(ipTrunkId)).toEqual({ kind: "ready", ipTrunkId });
    const trunk = sip.trunks.find((entry) => ownsSipObject(entry.metadata, ipTrunkId))!;
    expect(trunk).toMatchObject({ authUsername: "", password: "", numbers: [] });
    expect([...trunk.allowedAddresses].sort()).toEqual([...trustedAddresses(trustKey)!].sort());
    const rule = sip.rules.find((entry) => ownsSipObject(entry.metadata, ipTrunkId))!;
    expect(rule).toMatchObject({ type: "callee", roomPrefix: "", trunkIds: [trunk.id], hidePhoneNumber: true });
    expect(await row()).toMatchObject({ status: "ready", remote_trunk_id: trunk.id, remote_dispatch_rule_id: rule.id });
    expect(await service.isReady(bindingId, trustKey)).toBe(true);
    // The binding's own digest trunk is untouched, and is not mistaken for this one.
    expect(sip.trunks.find((entry) => entry.id === "ST_binding")).toMatchObject({ authUsername: "acalys-binding", password: "secret" });
  });

  it("writes nothing when converged, and repairs an address list someone widened", async () => {
    sip.log.length = 0;
    expect(await service.apply(ipTrunkId)).toEqual({ kind: "ready", ipTrunkId });
    expect(sip.log).toEqual([]);
    const trunk = sip.trunks.find((entry) => ownsSipObject(entry.metadata, ipTrunkId))!;
    trunk.allowedAddresses = [...trunk.allowedAddresses, "0.0.0.0/0"];
    expect(await service.apply(ipTrunkId)).toEqual({ kind: "ready", ipTrunkId });
    expect(sip.log).toEqual(["updateTrunk"]);
    expect(trunk.allowedAddresses).not.toContain("0.0.0.0/0");
  });

  it("replaces a rule someone re-scoped to every trunk", async () => {
    sip.rules.find((entry) => ownsSipObject(entry.metadata, ipTrunkId))!.trunkIds = [];
    sip.log.length = 0;
    expect(await service.apply(ipTrunkId)).toEqual({ kind: "ready", ipTrunkId });
    expect(sip.log).toEqual(["deleteRule", "createRule"]);
  });

  it("retires the trunk and rule, confirmed gone, and records it", async () => {
    expect(await service.retire(ipTrunkId)).toEqual({ kind: "retired", ipTrunkId });
    expect(sip.trunks.some((entry) => ownsSipObject(entry.metadata, ipTrunkId))).toBe(false);
    expect(sip.rules.some((entry) => ownsSipObject(entry.metadata, ipTrunkId))).toBe(false);
    expect(await row()).toMatchObject({ status: "retired" });
    expect(await service.isReady(bindingId, trustKey)).toBe(false);
    await expect(sql`UPDATE livekit_sip_ip_trunks SET status = 'ready' WHERE id = ${ipTrunkId}`).rejects.toMatchObject({ code: "23514" });
    // A new one can be made for the same binding and carrier.
    expect((await service.ensure(bindingId, trustKey)).created).toBe(true);
  });
});
