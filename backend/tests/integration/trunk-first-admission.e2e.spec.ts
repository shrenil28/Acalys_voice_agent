import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";
import { FakeSip } from "../helpers/fake-livekit-sip.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { LiveKitSipAdminFactory } from "../../src/modules/telephony/livekit-sip-admin.factory.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
import { LiveKitSipInboundTransport } from "../../src/modules/telephony/livekit-sip-inbound.transport.js";
import { carrierTrustKey, LiveKitSipIpTrunkService } from "../../src/modules/telephony/livekit-sip-ip-trunk.service.js";
import type { LiveKitSipRoomPort, ObservedSipParticipant } from "../../src/modules/telephony/livekit-sip-room.port.js";
import { InboundRuntimeBridgeService } from "../../src/modules/calls/inbound/inbound-runtime-bridge.service.js";
import { TrunkFirstAdmissionService } from "../../src/modules/calls/inbound/trunk-first-admission.service.js";
import {
  INBOUND_TELEPHONY_TRANSPORT, type InboundTelephonyTransport,
} from "../../src/modules/calls/inbound/inbound-telephony-transport.js";

/** LiveKit's rooms as the admitter reads them from the server; a removal ends a caller's leg. */
class FakeRooms implements LiveKitSipRoomPort {
  readonly rooms = new Map<string, ObservedSipParticipant[]>();
  readonly removed: Array<{ room: string; identity: string }> = [];
  unavailable = false;

  async sipParticipants(roomName: string): Promise<ObservedSipParticipant[]> {
    if (this.unavailable) throw new Error("LiveKit unreachable");
    return [...(this.rooms.get(roomName) ?? [])];
  }

  async removeParticipant(roomName: string, identity: string): Promise<void> {
    this.removed.push({ room: roomName, identity });
    this.rooms.set(roomName, (this.rooms.get(roomName) ?? []).filter((entry) => entry.identity !== identity));
  }
}

describe.sequential("trunk-first SIP admission", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let bridge: InboundRuntimeBridgeService;
  let admitter: TrunkFirstAdmissionService;
  let sip: FakeSip;
  const rooms = new FakeRooms();
  let orgId: string;
  let bindingId: string;
  let ipTrunkId: string;
  let remoteTrunkId: string;
  let remoteRuleId: string;
  let vobizIpTrunkId: string;
  let sequence = 0;

  const accountId = "telacct_exotel_trunk_first";
  const routed = "+918047115777";
  const unrouted = "+918047115778";
  const otherCarrier = "+918047115779";

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);

  /** A caller ringing in a fresh trunk-first room, placed by the Exotel address trunk's rule. */
  function ringing(overrides: Partial<Record<string, string>> = {}, dialled = "08047115777"): { room: string; callId: string } {
    sequence += 1;
    const room = `acalys-tf-${dialled}_Ab${sequence}Cd`;
    const callId = `SCL_trunkfirst${sequence}`;
    rooms.rooms.set(room, [{
      identity: `sip_caller_${sequence}`,
      attributes: {
        "sip.callID": callId,
        "sip.callStatus": "ringing",
        "sip.trunkID": remoteTrunkId,
        "sip.ruleID": remoteRuleId,
        "sip.trunkPhoneNumber": dialled,
        "sip.phoneNumber": "09812345678",
        ...overrides,
      } as Record<string, string>,
    }]);
    return { room, callId };
  }

  async function arrive(room: string): Promise<void> {
    expect(await bridge.recordTrunkFirstArrival({ roomName: room, ipTrunkId, jobId: `AJ_${room}` })).toEqual({ state: "pending" });
    await admitter.runOnce();
  }

  const arrival = async (room: string) =>
    (await sql<Array<Record<string, any>>>`SELECT * FROM sip_trunk_first_arrivals WHERE room_name = ${room}`)[0];
  const admission = async (callId: string) =>
    (await sql<Array<Record<string, any>>>`SELECT * FROM inbound_call_admissions WHERE provider = 'exotel' AND provider_call_id = ${callId}`)[0];

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 3, prepare: false });
    bridge = app.get(InboundRuntimeBridgeService);
    admitter = app.get(TrunkFirstAdmissionService);
    sip = new FakeSip();
    const factory = app.get(LiveKitSipAdminFactory) as unknown as Record<string, unknown>;
    factory.forBinding = async () => sip;
    factory.roomsForBinding = async () => rooms;

    // The REAL transport: the session insert and its room rule are part of what is under test.
    const real = app.get(LiveKitSipInboundTransport);
    const container = app.get<Record<string, unknown>>(INBOUND_TELEPHONY_TRANSPORT);
    container.kind = real.kind;
    container.isInstalled = () => real.isInstalled();
    container.bindingForNewCall = (input: Parameters<InboundTelephonyTransport["bindingForNewCall"]>[0]) => real.bindingForNewCall(input);
    container.lockForAdmissionTx = (tx: any, id: string) => real.lockForAdmissionTx(tx, id);
    container.freezeTx = (tx: any, input: Parameters<InboundTelephonyTransport["freezeTx"]>[1]) => real.freezeTx(tx, input);
    container.buildAnswer = (target: Parameters<InboundTelephonyTransport["buildAnswer"]>[0]) => real.buildAnswer(target);

    const owner = await signup(app, "trunk-first@example.test", "Trunk First Org");
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: owner.cookie }, payload: { name: "Exotel Answerer" },
    });
    const assistantId = json<any>(created).id;
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie: owner.cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    orgId = owner.body.organization.id;

    const sealed = app.get(EncryptionService).encrypt(JSON.stringify({
      accountSid: "acmeindia1", apiKey: "exotel-api-key-fixture", apiToken: "exotel-api-token-fixture", region: "mumbai",
    }), telephonyProviderAccountSecretAad(orgId, accountId));
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'exotel', 'Exotel', 'exotel', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, inbound_assistant_id, telephony_provider_account_id)
      VALUES ('pn_exotel_routed', ${orgId}, 'exotel', ${routed}, 'Exotel line', 'requires_setup', ${assistantId}, ${accountId}),
             ('pn_exotel_unrouted', ${orgId}, 'exotel', ${unrouted}, 'Unrouted', 'requires_setup', NULL, ${accountId})
    `;
    // The same organization's number on ANOTHER carrier: an Exotel INVITE cannot reach it.
    const vobizAccountId = "telacct_vobiz_elsewhere";
    const vobizSealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ authId: "MA_PU0XU668", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" }),
      telephonyProviderAccountSecretAad(orgId, vobizAccountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${vobizAccountId}, ${orgId}, 'vobiz', 'Vobiz', 'vobiz', ${vobizSealed.ciphertext}, ${vobizSealed.iv},
                ${vobizSealed.tag}, ${vobizSealed.keyVersion})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, inbound_assistant_id, telephony_provider_account_id)
      VALUES ('pn_exotel_elsewhere', ${orgId}, 'vobiz', ${otherCarrier}, 'Vobiz line', 'requires_setup', ${assistantId}, ${vobizAccountId})
    `;

    const bindings = app.get(LiveKitSipBindingService);
    const ensured = await bindings.ensureForOrganization(orgId);
    expect((await bindings.apply(ensured.bindingId)).kind).toBe("ready");
    bindingId = ensured.bindingId;

    const ipTrunks = app.get(LiveKitSipIpTrunkService);
    const exotel = await ipTrunks.ensure(bindingId, carrierTrustKey("exotel"));
    expect((await ipTrunks.apply(exotel.ipTrunkId)).kind).toBe("ready");
    ipTrunkId = exotel.ipTrunkId;
    const [trunkRow] = await sql<Array<Record<string, any>>>`SELECT * FROM livekit_sip_ip_trunks WHERE id = ${ipTrunkId}`;
    remoteTrunkId = trunkRow!.remote_trunk_id;
    remoteRuleId = trunkRow!.remote_dispatch_rule_id;
    const vobiz = await ipTrunks.ensure(bindingId, carrierTrustKey("vobiz"));
    vobizIpTrunkId = vobiz.ipTrunkId;
  });

  beforeEach(() => {
    rooms.unavailable = false;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("converges Exotel's address trunk as trunk-first: prefixed random rooms, caller number kept, trunk named to the job", () => {
    const rule = sip.rules.find((entry) => entry.id === remoteRuleId)!;
    expect(rule).toMatchObject({
      roomPrefix: "acalys-tf-", randomize: true, hidePhoneNumber: false,
      agentMetadata: JSON.stringify({ trunkFirst: ipTrunkId }), trunkIds: [remoteTrunkId],
    });
    const trunk = sip.trunks.find((entry) => entry.id === remoteTrunkId)!;
    expect(trunk.allowedAddresses).toEqual(["129.154.231.198", "35.154.174.161", "98.130.5.99"]);
    expect(trunk.authUsername).toBe("");
  });

  it("admits a ringing Exotel caller into the room LiveKit made, then answers, provisions and activates it", async () => {
    const { room, callId } = ringing();
    await arrive(room);

    const decided = await arrival(room);
    expect(decided).toMatchObject({ state: "admitted", attempts: 1, outcome_code: null });
    const row = await admission(callId);
    expect(row).toMatchObject({ state: "answer_requested", org_id: orgId, phone_number_id: "pn_exotel_routed", sip_binding_id: bindingId });
    expect(decided!.admission_id).toBe(row!.id);
    const [session] = await sql<Array<Record<string, any>>>`SELECT * FROM runtime_sessions WHERE call_id = ${row!.call_id}`;
    expect(session).toMatchObject({ provider_room_name: room, sip_carriage: "trunk_first", sip_binding_id: bindingId, state: "provisioning" });
    const [call] = await sql<Array<Record<string, any>>>`SELECT status, customer, caller_number, telephony_provider FROM calls WHERE id = ${row!.call_id}`;
    // Both numbers arrived in national form and were read as India's.
    expect(call).toMatchObject({ status: "ringing", caller_number: "+919812345678", telephony_provider: "exotel" });
    expect(rooms.removed).toEqual([]);

    // A second job in the same room reads the first decision; nothing is recorded twice.
    expect(await bridge.recordTrunkFirstArrival({ roomName: room, ipTrunkId, jobId: "AJ_second" })).toEqual({ state: "admitted" });
    expect((await sql`SELECT count(*)::int AS n FROM sip_trunk_first_arrivals WHERE room_name = ${room}`)[0]!.n).toBe(1);

    const attached = await bridge.attachSipDispatch(room, "AJ_worker");
    expect(attached).toMatchObject({ orgId, callId: row!.call_id, trunkFirst: true });
    // Attached while ringing: not answered yet, so the admission has not moved.
    expect((await admission(callId))!.state).toBe("answer_requested");

    expect(await bridge.markTrunkFirstAnswered(orgId, row!.call_id)).toBe("advanced");
    expect(await admission(callId)).toMatchObject({ state: "provisioning" });
    expect((await admission(callId))!.answered_at).not.toBeNull();
    expect((await sql`SELECT status FROM calls WHERE id = ${row!.call_id}`)[0]!.status).toBe("in-progress");
    expect(await bridge.markTrunkFirstAnswered(orgId, row!.call_id)).toBe("ignored");
    expect(await bridge.markActive(orgId, row!.call_id)).toBe("advanced");
    expect((await admission(callId))!.state).toBe("active");
  });

  it("settles an admitted caller who hangs up while ringing as never answered, ending the Call and freeing capacity", async () => {
    const { room, callId } = ringing();
    await arrive(room);
    const row = (await admission(callId))!;
    expect(row.state).toBe("answer_requested");
    const leases = async () => (await sql`SELECT count(*)::int AS n FROM inbound_call_capacity_leases WHERE admission_id = ${row.id} AND released_at IS NULL`)[0]!.n;
    expect(await leases()).toBe(1);

    expect(await bridge.markTrunkFirstUnanswered(orgId, row.call_id, "caller_left_before_answer")).toBe("advanced");
    expect(await admission(callId)).toMatchObject({ state: "answer_failed", failure_code: "caller_left_before_answer" });
    expect((await sql`SELECT status, ended_reason FROM calls WHERE id = ${row.call_id}`)[0]).toMatchObject({
      status: "ended", ended_reason: "caller_left_before_answer",
    });
    expect(await leases()).toBe(0);
    // An answered call is never rewritten as unanswered.
    expect(await bridge.markTrunkFirstUnanswered(orgId, row.call_id, "again")).toBe("ignored");
  });

  it("refuses, and ends the ringing leg, when the room's caller did not come through this trunk's rule", async () => {
    const { room, callId } = ringing({ "sip.ruleID": "SDR_somebody_else" });
    await arrive(room);
    expect(await arrival(room)).toMatchObject({ state: "refused", outcome_code: "room_not_trunk_first", admission_id: null });
    expect(await admission(callId)).toBeUndefined();
    expect(rooms.removed.at(-1)).toMatchObject({ room });

    const second = ringing();
    rooms.rooms.get(second.room)!.push({ identity: "sip_extra", attributes: { ...rooms.rooms.get(second.room)![0]!.attributes } });
    await arrive(second.room);
    expect(await arrival(second.room)).toMatchObject({ state: "refused", outcome_code: "room_not_trunk_first" });
  });

  it("refuses a number that is not an Exotel registration, including this organization's number on another carrier", async () => {
    for (const dialled of ["08047110000", otherCarrier]) {
      const { room, callId } = ringing({}, dialled);
      await arrive(room);
      expect(await arrival(room)).toMatchObject({ state: "refused", outcome_code: "number_unknown" });
      expect(await admission(callId)).toBeUndefined();
      expect(rooms.removed.at(-1)).toMatchObject({ room });
    }
    const unreadable = ringing({ "sip.trunkPhoneNumber": "trmum1f708622631" });
    await arrive(unreadable.room);
    expect(await arrival(unreadable.room)).toMatchObject({ state: "refused", outcome_code: "dialled_number_unreadable" });
  });

  it("refuses through the shared admission decision, which records it like any carrier's refusal", async () => {
    const { room, callId } = ringing({}, "08047115778");
    await arrive(room);
    expect(await arrival(room)).toMatchObject({ state: "refused", outcome_code: "admission_reject" });
    expect(await admission(callId)).toMatchObject({ state: "refused", refusal_code: "number_not_routed" });
    expect(rooms.removed.at(-1)).toMatchObject({ room });
  });

  it("never takes a new decision for a caller that is not ringing, and does nothing for one already gone", async () => {
    const answered = ringing({ "sip.callStatus": "active" });
    await arrive(answered.room);
    expect(await arrival(answered.room)).toMatchObject({ state: "refused", outcome_code: "caller_not_ringing" });
    expect(await admission(answered.callId)).toBeUndefined();

    const gone = ringing();
    rooms.rooms.set(gone.room, []);
    const removedBefore = rooms.removed.length;
    await arrive(gone.room);
    expect(await arrival(gone.room)).toMatchObject({ state: "refused", outcome_code: "caller_gone" });
    expect(rooms.removed.length).toBe(removedBefore);
  });

  it("retries while LiveKit cannot be read, then releases the caller", async () => {
    const { room, callId } = ringing();
    rooms.unavailable = true;
    await arrive(room);
    expect(await arrival(room)).toMatchObject({ state: "pending", attempts: 1, lease_expires_at: null });
    for (let attempt = 2; attempt <= 5; attempt += 1) await admitter.runOnce();
    expect(await arrival(room)).toMatchObject({ state: "refused", outcome_code: "admission_deferred", attempts: 5 });
    expect(await admission(callId)).toBeUndefined();
  });

  it("closes an arrival nobody decided while the caller could still have been waiting", async () => {
    const { room } = ringing();
    await sql`
      INSERT INTO sip_trunk_first_arrivals (id, ip_trunk_id, room_name, job_id, received_at)
      VALUES ('tfarr_expired_fixture', ${ipTrunkId}, ${room}, 'AJ_old', now() - interval '2 minutes')
    `;
    await admitter.runOnce();
    expect(await arrival(room)).toMatchObject({ state: "refused", outcome_code: "arrival_expired", attempts: 0 });
  });

  it("records an arrival only for a live trunk-first trunk and a trunk-first room", async () => {
    const { room } = ringing();
    expect(await bridge.recordTrunkFirstArrival({ roomName: room, ipTrunkId: vobizIpTrunkId, jobId: "AJ_x" })).toBeNull();
    expect(await bridge.recordTrunkFirstArrival({ roomName: "0b6a4c1e-7a4f-4c34-9d0f-2f1f7a9b1c2d", ipTrunkId, jobId: "AJ_x" })).toBeNull();
    expect(await bridge.recordTrunkFirstArrival({ roomName: room, ipTrunkId: "lkip_missing", jobId: "AJ_x" })).toBeNull();
    expect(await arrival(room)).toBeUndefined();
  });

  it("holds the database to one carriage per session and one shape per carriage", async () => {
    const [session] = await sql<Array<Record<string, any>>>`SELECT id FROM runtime_sessions WHERE sip_carriage = 'trunk_first' LIMIT 1`;
    await expect(sql`UPDATE runtime_sessions SET sip_carriage = 'room_token' WHERE id = ${session!.id}`).rejects.toThrow();
    const [settled] = await sql<Array<Record<string, any>>>`SELECT id FROM sip_trunk_first_arrivals WHERE state = 'admitted' LIMIT 1`;
    await expect(sql`UPDATE sip_trunk_first_arrivals SET state = 'pending', settled_at = NULL, admission_id = NULL WHERE id = ${settled!.id}`)
      .rejects.toThrow(/terminal/);
    await expect(sql`
      INSERT INTO sip_trunk_first_arrivals (id, ip_trunk_id, room_name, job_id)
      VALUES ('tfarr_bad_room', ${ipTrunkId}, 'caller-+919812345678', 'AJ_bad')
    `).rejects.toThrow();
  });
});
