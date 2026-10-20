import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";
import { FakeSip } from "../helpers/fake-livekit-sip.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { LiveKitSipAdminFactory } from "../../src/modules/telephony/livekit-sip-admin.factory.js";
import { LiveKitSipInboundTransport } from "../../src/modules/telephony/livekit-sip-inbound.transport.js";
import { LiveKitSipIpTrunkService, pbxTrustKey } from "../../src/modules/telephony/livekit-sip-ip-trunk.service.js";
import { ownsSipObject } from "../../src/modules/telephony/livekit-sip-spec.js";
import { TelephonyProvisioningService } from "../../src/modules/telephony/telephony-provisioning.service.js";
import { CarrierNumberProvisioningService } from "../../src/modules/telephony/carrier-number-provisioning.service.js";
import type { LiveKitSipRoomPort, ObservedSipParticipant } from "../../src/modules/telephony/livekit-sip-room.port.js";
import { InboundRuntimeBridgeService } from "../../src/modules/calls/inbound/inbound-runtime-bridge.service.js";
import { TrunkFirstAdmissionService } from "../../src/modules/calls/inbound/trunk-first-admission.service.js";
import {
  INBOUND_TELEPHONY_TRANSPORT, type InboundTelephonyTransport,
} from "../../src/modules/calls/inbound/inbound-telephony-transport.js";

class FakeRooms implements LiveKitSipRoomPort {
  readonly rooms = new Map<string, ObservedSipParticipant[]>();
  readonly removed: string[] = [];
  async sipParticipants(roomName: string) { return [...(this.rooms.get(roomName) ?? [])]; }
  async removeParticipant(roomName: string) { this.removed.push(roomName); this.rooms.set(roomName, []); }
}

const PBX = {
  host: "8.8.4.4", port: 5061, transport: "tls", signallingAddresses: ["203.0.114.10", "198.51.101.0/24"],
  inboundUsername: "acalys-in", inboundPassword: "Inbound-Passw0rd-1234",
  outboundUsername: "acalys-out", outboundPassword: "Outbound-Passw0rd-5678",
};

describe.sequential("Asterisk inbound: a customer's PBX, trunk-first", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let orgId: string;
  let otherOrgId: string;
  let ipTrunkId: string;
  let otherIpTrunkId: string;
  let sequence = 0;
  const sip = new FakeSip();
  const rooms = new FakeRooms();
  const accountId = "telacct_asterisk_primary";
  const otherAccountId = "telacct_asterisk_other";

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);

  async function tenant(email: string, account: string, number: string, pbx: typeof PBX): Promise<string> {
    const owner = await signup(app, email, `${email} org`);
    const created = await inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: owner.cookie }, payload: { name: "PBX Answerer" } });
    const assistantId = json<any>(created).id;
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie: owner.cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    const org = owner.body.organization.id as string;
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify(pbx), telephonyProviderAccountSecretAad(org, account));
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${account}, ${org}, 'asterisk', ${account}, ${account}, ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, inbound_assistant_id, telephony_provider_account_id)
      VALUES (${`pn_${account}`}, ${org}, 'asterisk', ${number}, 'PBX line', 'requires_setup', ${assistantId}, ${account})
    `;
    return org;
  }

  function ringing(trunkId: string, dialled: string, room = `acalys-tf-${dialled}_R${++sequence}`): { room: string; callId: string } {
    const trunk = sip.trunks.find((entry) => entry.id === trunkId)!;
    const rule = sip.rules.find((entry) => entry.trunkIds.includes(trunkId))!;
    const callId = `SCL_pbx${sequence}`;
    rooms.rooms.set(room, [{
      identity: `sip_${sequence}`,
      attributes: {
        "sip.callID": callId, "sip.callStatus": "ringing", "sip.trunkID": trunk.id, "sip.ruleID": rule.id,
        "sip.trunkPhoneNumber": dialled, "sip.phoneNumber": "+14155550199",
      },
    }]);
    return { room, callId };
  }

  const remoteTrunkOf = async (id: string) =>
    (await sql<Array<Record<string, any>>>`SELECT remote_trunk_id FROM livekit_sip_ip_trunks WHERE id = ${id}`)[0]!.remote_trunk_id as string;
  const arrival = async (room: string) =>
    (await sql<Array<Record<string, any>>>`SELECT * FROM sip_trunk_first_arrivals WHERE room_name = ${room}`)[0];

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 3, prepare: false });
    const factory = app.get(LiveKitSipAdminFactory) as unknown as Record<string, unknown>;
    factory.forBinding = async () => sip;
    factory.roomsForBinding = async () => rooms;
    const real = app.get(LiveKitSipInboundTransport);
    const container = app.get<Record<string, unknown>>(INBOUND_TELEPHONY_TRANSPORT);
    container.kind = real.kind;
    container.isInstalled = () => real.isInstalled();
    container.bindingForNewCall = (input: Parameters<InboundTelephonyTransport["bindingForNewCall"]>[0]) => real.bindingForNewCall(input);
    container.lockForAdmissionTx = (tx: any, id: string) => real.lockForAdmissionTx(tx, id);
    container.freezeTx = (tx: any, input: Parameters<InboundTelephonyTransport["freezeTx"]>[1]) => real.freezeTx(tx, input);
    container.buildAnswer = (target: Parameters<InboundTelephonyTransport["buildAnswer"]>[0]) => real.buildAnswer(target);

    orgId = await tenant("pbx-primary@example.test", accountId, "+14155550100", PBX);
    otherOrgId = await tenant("pbx-other@example.test", otherAccountId, "+14155550200", {
      ...PBX, signallingAddresses: ["203.0.114.99"], inboundUsername: "other-in",
    });
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("builds, per connection, a trunk-first LiveKit trunk trusting its declared addresses AND its digest", async () => {
    const telephony = app.get(TelephonyProvisioningService);
    expect(await telephony.provisionNumber(orgId, `pn_${accountId}`)).toMatchObject({ sip: "ready", carrier: "ready", ready: true });
    expect(await telephony.provisionNumber(otherOrgId, `pn_${otherAccountId}`)).toMatchObject({ ready: true });
    const [row] = await sql<Array<Record<string, any>>>`SELECT * FROM livekit_sip_ip_trunks WHERE trust_key = ${pbxTrustKey(accountId)}`;
    ipTrunkId = row!.id;
    otherIpTrunkId = (await sql<Array<Record<string, any>>>`SELECT id FROM livekit_sip_ip_trunks WHERE trust_key = ${pbxTrustKey(otherAccountId)}`)[0]!.id;
    const trunk = sip.trunks.find((entry) => ownsSipObject(entry.metadata, ipTrunkId))!;
    expect(trunk).toMatchObject({ authUsername: "acalys-in", password: "Inbound-Passw0rd-1234" });
    expect([...trunk.allowedAddresses].sort()).toEqual(["198.51.101.0/24", "203.0.114.10"]);
    expect(sip.rules.find((entry) => ownsSipObject(entry.metadata, ipTrunkId))).toMatchObject({ roomPrefix: "acalys-tf-", randomize: true });
    // The digest reaches LiveKit alone: no row of Acalys' own carries it.
    const [dump] = await sql`SELECT row_to_json(t)::text AS body FROM livekit_sip_ip_trunks t WHERE id = ${ipTrunkId}`;
    expect(dump!.body).not.toContain("Inbound-Passw0rd-1234");
  });

  it("admits a call from the PBX to its own number, in E.164 with or without the plus", async () => {
    const bridge = app.get(InboundRuntimeBridgeService);
    const admitter = app.get(TrunkFirstAdmissionService);
    for (const dialled of ["+14155550100", "14155550100"]) {
      const { room, callId } = ringing(await remoteTrunkOf(ipTrunkId), dialled);
      expect(await bridge.recordTrunkFirstArrival({ roomName: room, ipTrunkId, jobId: `AJ_${room}` })).toEqual({ state: "pending" });
      await admitter.runOnce();
      expect(await arrival(room)).toMatchObject({ state: "admitted" });
      const [admission] = await sql<Array<Record<string, any>>>`SELECT * FROM inbound_call_admissions WHERE provider_call_id = ${callId}`;
      expect(admission).toMatchObject({ provider: "asterisk", org_id: orgId, phone_number_id: `pn_${accountId}`, state: "answer_requested" });
    }
  });

  it("never lets one customer's PBX reach another customer's number, nor an extension without a country code", async () => {
    const bridge = app.get(InboundRuntimeBridgeService);
    const admitter = app.get(TrunkFirstAdmissionService);
    // The other customer's PBX, on its own trunk, dialling the primary customer's number.
    const crossed = ringing(await remoteTrunkOf(otherIpTrunkId), "+14155550100");
    await bridge.recordTrunkFirstArrival({ roomName: crossed.room, ipTrunkId: otherIpTrunkId, jobId: "AJ_crossed" });
    await admitter.runOnce();
    expect(await arrival(crossed.room)).toMatchObject({ state: "refused", outcome_code: "number_unknown" });
    expect(rooms.removed).toContain(crossed.room);

    const extension = ringing(await remoteTrunkOf(ipTrunkId), "8000");
    await bridge.recordTrunkFirstArrival({ roomName: extension.room, ipTrunkId, jobId: "AJ_ext" });
    await admitter.runOnce();
    expect(await arrival(extension.room)).toMatchObject({ state: "refused", outcome_code: "dialled_number_unreadable" });
  });

  it("rewrites LiveKit's trunk when the connection's password rotates, though nothing observable changed", async () => {
    const rotated = { ...PBX, inboundPassword: "Rotated-Passw0rd-9999" };
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify(rotated), telephonyProviderAccountSecretAad(orgId, accountId));
    await sql`
      UPDATE telephony_provider_accounts
         SET secret_ciphertext = ${sealed.ciphertext}, secret_iv = ${sealed.iv}, secret_tag = ${sealed.tag},
             encryption_key_version = ${sealed.keyVersion}, secret_version = secret_version + 1, secret_rotated_at = now()
       WHERE id = ${accountId}`;
    const service = app.get(LiveKitSipIpTrunkService);
    expect(await service.isReady((await sql`SELECT sip_binding_id FROM livekit_sip_ip_trunks WHERE id = ${ipTrunkId}`)[0]!.sip_binding_id, pbxTrustKey(accountId))).toBe(false);
    expect(await service.apply(ipTrunkId)).toMatchObject({ kind: "ready" });
    expect(sip.trunks.find((entry) => ownsSipObject(entry.metadata, ipTrunkId))!.password).toBe("Rotated-Passw0rd-9999");
  });

  it("leaves nothing at the PBX to release, and holds address trunks to a known trust key", async () => {
    await sql`UPDATE phone_numbers SET deleted_at = now(), deletion_requested_at = now(), revision = revision + 1 WHERE id = ${`pn_${accountId}`}`;
    expect(await app.get(CarrierNumberProvisioningService).release(orgId, `pn_${accountId}`)).toMatchObject({ kind: "released" });
    const [binding] = await sql`SELECT sip_binding_id FROM livekit_sip_ip_trunks WHERE id = ${ipTrunkId}`;
    await expect(sql`
      INSERT INTO livekit_sip_ip_trunks (id, sip_binding_id, trust_key, desired_revision)
      VALUES ('lkip_bad_key', ${binding!.sip_binding_id}, 'pbx:../../etc', 'r')
    `).rejects.toThrow();
  });
});
