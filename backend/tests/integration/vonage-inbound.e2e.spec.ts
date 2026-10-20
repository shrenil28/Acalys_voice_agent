import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";
import { FakeVonage } from "../helpers/fake-vonage.js";
import { vonageToken } from "../helpers/vonage-jwt.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { env } from "../../src/config/env.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { CarrierApplicationService } from "../../src/modules/telephony/carrier-application/carrier-application.service.js";
import { CarrierNumberProvisioningService } from "../../src/modules/telephony/carrier-number-provisioning.service.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
import { CarrierCallFactsService } from "../../src/modules/telephony/carrier-call-facts.service.js";
import { LiveKitSipIpTrunkService } from "../../src/modules/telephony/livekit-sip-ip-trunk.service.js";
import {
  INBOUND_TELEPHONY_TRANSPORT,
  type InboundAnswerPlan,
} from "../../src/modules/calls/inbound/inbound-telephony-transport.js";

const API_KEY = "a1b2c3d4";
const API_SECRET = "Vonage-api-secret-fixture";
const SIGNATURE_SECRET = "vonage-signature-secret-fixture-0123";

describe.sequential("Vonage inbound calls", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let orgId: string;
  let applicationId: string;
  let remoteApplicationId: string;
  let previousBase: string | undefined;
  let installed = true;
  let trunkReady = true;
  const realFetch = globalThis.fetch;
  const vonage = new FakeVonage(API_KEY, API_SECRET, realFetch);
  const accountId = "telacct_vonage_inbound";
  const sipBindingId = "lksip_vonage_fixture";
  const routed = "+918012345678";
  const unrouted = "+918012345679";
  const caller = "+919812345678";

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const base = () => env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/$/, "");

  /** A request exactly as Vonage sends it: a JSON body and a JWT bound to those bytes. */
  function post(route: "answer" | "event" | "dial", body: Record<string, unknown>, options: {
    secret?: string; apiKey?: string; application?: string; iat?: number; authorization?: string | null;
    mutate?: (claims: Record<string, unknown>) => Record<string, unknown>; header?: Record<string, unknown>; sign?: string | Buffer;
  } = {}) {
    const payload = JSON.stringify(body);
    const token = vonageToken({
      secret: options.secret ?? SIGNATURE_SECRET, apiKey: options.apiKey ?? API_KEY, body: options.sign ?? payload,
      ...(options.iat === undefined ? {} : { iat: options.iat }),
      ...(options.mutate ? { mutate: options.mutate } : {}),
      ...(options.header ? { header: options.header } : {}),
    });
    return inject({
      method: "POST",
      url: `/carrier/vonage/events/${options.application ?? applicationId}/${route}`,
      headers: {
        "content-type": "application/json",
        ...(options.authorization === null ? {} : { authorization: options.authorization ?? `Bearer ${token}` }),
      },
      payload,
    });
  }
  const answerBody = (conversation: string, to = routed) => ({
    to: to.slice(1), from: caller.slice(1), uuid: `leg-${conversation}`, conversation_uuid: conversation, region_url: "https://api-eu.vonage.com",
  });
  const admissions = () => sql<Array<Record<string, any>>>`SELECT * FROM inbound_call_admissions WHERE provider = 'vonage' ORDER BY received_at`;
  const ledgerCount = async () => (await sql`SELECT count(*)::int AS n FROM carrier_webhook_events WHERE provider = 'vonage'`)[0]!.n as number;
  const admission = async (conversation: string) => (await admissions()).find((row) => row.provider_call_id === conversation);

  beforeAll(async () => {
    previousBase = process.env.TELEPHONY_PUBLIC_BASE_URL;
    process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase || "https://carrier.acalys.test";
    vi.stubGlobal("fetch", vonage.fetch);
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });

    await sql`
      INSERT INTO livekit_sip_bindings (
        id, org_id, project_source, project_credential_id, project_server_url,
        sip_endpoint_host, sip_username, sip_password_ciphertext, sip_password_iv,
        sip_password_tag, sip_password_key_version, desired_revision,
        remote_inbound_trunk_id, remote_dispatch_rule_id, observed_revision,
        secret_generation, remote_secret_generation, status
      ) VALUES (
        ${sipBindingId}, NULL, 'platform', NULL, 'wss://platform.livekit.cloud',
        'platform.sip.livekit.cloud', 'acalys-vonage-fixture', 'c', 'i', 't', 1,
        'fixture-revision', 'ST_fixture', 'SDR_fixture', 'fixture-revision', 1, 1, 'ready'
      )
    `;
    const container = app.get<Record<string, unknown>>(INBOUND_TELEPHONY_TRANSPORT);
    container.isInstalled = () => installed;
    container.bindingForNewCall = async () => ({ bindingId: sipBindingId });
    container.lockForAdmissionTx = (tx: any, id: string) => app.get(LiveKitSipBindingService).lockForAdmissionTx(tx, id);
    container.freezeTx = async (_tx: any, { callId }: { callId: string }) => ({
      kind: "sip", roomName: `room-${callId}`, endpointHost: "sip.acalys.test",
      username: "acalys-test", password: "test-sip-password", bindingId: sipBindingId,
    });
    container.buildAnswer = (target: any): InboundAnswerPlan => ({
      kind: "sip", uri: `sip:${target.roomName}@${target.endpointHost};transport=tcp`,
      username: target.username, password: target.password, headers: {},
    });
    (app.get(LiveKitSipIpTrunkService) as unknown as Record<string, unknown>).isReady =
      async (bindingId: string, trustKey: string) => trunkReady && bindingId === sipBindingId && trustKey === "carrier:vonage";

    const owner = await signup(app, "vonage-inbound@example.test", "Vonage Inbound");
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: owner.cookie }, payload: { name: "Vonage Answerer" },
    });
    const assistantId = json<any>(created).id;
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie: owner.cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    orgId = owner.body.organization.id;
    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ apiKey: API_KEY, apiSecret: API_SECRET, signatureSecret: SIGNATURE_SECRET }),
      telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'vonage', 'Vonage', 'vonage', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, inbound_assistant_id, telephony_provider_account_id)
      VALUES ('pn_vo_routed', ${orgId}, 'vonage', ${routed}, 'Vonage line', 'requires_setup', ${assistantId}, ${accountId}),
             ('pn_vo_unrouted', ${orgId}, 'vonage', ${unrouted}, 'Unrouted', 'requires_setup', NULL, ${accountId})
    `;
    vonage.addNumber(routed.slice(1));
    vonage.addNumber(unrouted.slice(1));
  });

  beforeEach(() => {
    installed = true;
    trunkReady = true;
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    if (previousBase === undefined) delete process.env.TELEPHONY_PUBLIC_BASE_URL;
    else process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase;
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("creates the voice application with signed callbacks and links each number to it, storing no key", async () => {
    const numbers = app.get(CarrierNumberProvisioningService);
    expect(await numbers.provision(orgId, "pn_vo_routed")).toMatchObject({ kind: "pending", code: "carrier_application_pending" });
    const [row] = await sql<Array<Record<string, any>>>`SELECT * FROM telephony_carrier_applications WHERE telephony_provider_account_id = ${accountId}`;
    applicationId = row!.id;
    expect(await app.get(CarrierApplicationService).apply(applicationId)).toMatchObject({ kind: "ready" });
    const remote = [...vonage.applications.values()][0]!;
    remoteApplicationId = remote.id;
    expect(remote.name).toBe(`acalys-${applicationId}`);
    expect(remote.capabilities.voice).toMatchObject({
      webhooks: {
        answer_url: { address: `${base()}/carrier/vonage/events/${applicationId}/answer`, http_method: "POST" },
        event_url: { address: `${base()}/carrier/vonage/events/${applicationId}/event`, http_method: "POST" },
      },
      signed_callbacks: true,
    });
    expect(remote.capabilities.voice!.webhooks.fallback_answer_url).toBeUndefined();

    expect(await numbers.provision(orgId, "pn_vo_routed")).toMatchObject({ kind: "ready" });
    expect(await numbers.provision(orgId, "pn_vo_unrouted")).toMatchObject({ kind: "ready" });
    for (const number of [routed, unrouted]) {
      expect(vonage.numbers.get(number.slice(1))).toMatchObject({ app_id: remote.id, voiceCallbackType: "app", voiceCallbackValue: remote.id });
    }
    expect(vonage.lastNumberUpdate).toMatchObject({ country: "IN", app_id: remote.id });
    // The private key Vonage returned on create was never read, so it cannot have been stored.
    const stored = JSON.stringify(await sql`SELECT * FROM telephony_carrier_applications`)
      + JSON.stringify(await sql`SELECT payload::text FROM outbox_events`);
    expect(stored).not.toContain("PRIVATE-KEY-NEVER-STORED");
  });

  it("answers a signed call with an NCCO connecting the frozen room, carrying no credential", async () => {
    const response = await post("answer", answerBody("CON-1"));
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
    const [row] = await admissions();
    expect(row).toMatchObject({ provider: "vonage", provider_call_id: "CON-1", state: "answer_requested", phone_number_id: "pn_vo_routed" });
    expect(JSON.parse(response.body)).toEqual([{
      action: "connect",
      from: routed.slice(1),
      timeout: 30,
      eventType: "asynchronous",
      eventUrl: [`${base()}/carrier/vonage/events/${applicationId}/dial`],
      eventMethod: "POST",
      endpoint: [{ type: "sip", uri: `sip:room-${row!.call_id}@sip.acalys.test;transport=tcp` }],
    }]);
    expect(response.body).not.toContain("test-sip-password");
    const [ledger] = await sql`SELECT event_kind, identity_source, outcome FROM carrier_webhook_events WHERE provider = 'vonage'`;
    expect(ledger).toMatchObject({ event_kind: "inbound_call", identity_source: "canonical_digest", outcome: "answer_requested" });

    // Vonage retrying the request (a fresh token over the same body) reaches the same decision and room.
    const again = await post("answer", answerBody("CON-1"));
    expect(again.body).toBe(response.body);
    expect(await admissions()).toHaveLength(1);
  });

  it("refuses everything that does not verify as Vonage's, identically, leaving nothing behind", async () => {
    const before = (await admissions()).length;
    const ledgerBefore = await ledgerCount();
    const now = Math.floor(Date.now() / 1000);
    const body = answerBody("CON-forged");
    const attempts = [
      post("answer", body, { secret: "someone-elses-signature-secret" }),
      post("answer", body, { authorization: null }),
      post("answer", body, { authorization: "Bearer not.a.jwt" }),
      post("answer", body, { apiKey: "ffffffff" }),
      post("answer", body, { iat: now - 3600 }),
      post("answer", body, { iat: now + 3600 }),
      // A genuine token over a different body: the hash no longer matches.
      post("answer", body, { sign: JSON.stringify(answerBody("CON-other")) }),
      post("answer", body, { mutate: ({ payload_hash: _dropped, ...rest }) => rest }),
      post("answer", body, { mutate: (claims) => ({ ...claims, iss: "Someone" }) }),
      post("answer", body, { mutate: (claims) => ({ ...claims, exp: now - 10 }) }),
      // An unsigned token: never accepted, whatever the header claims.
      post("answer", body, { header: { alg: "none" } }),
      post("answer", body, { header: { alg: "HS512" } }),
      post("answer", body, { application: "tcapp_nobody" }),
    ];
    const responses = await Promise.all(attempts);
    for (const response of responses) expect(response.statusCode).toBe(403);
    expect(new Set(responses.map((response) => response.body)).size).toBe(1);
    expect((await admissions()).length).toBe(before);
    expect(await ledgerCount()).toBe(ledgerBefore);
  });

  it("drops a call to a number that is no registration of the account, unanswered and recorded refused", async () => {
    const refused = await post("answer", answerBody("CON-unrouted", unrouted));
    expect(refused.statusCode).toBe(403);
    expect(refused.body).toBe("refused");
    expect(await admission("CON-unrouted")).toMatchObject({ state: "refused", refusal_code: "number_not_routed" });
    // A number the account never registered at all: nothing to admit.
    const stranger = await post("answer", answerBody("CON-stranger", "+918099999999"));
    expect(stranger.statusCode).toBe(403);
    expect(await admission("CON-stranger")).toBeUndefined();
  });

  it("forwards a refused call to the number's fallback from the number that was called", async () => {
    await sql`UPDATE phone_numbers SET fallback_destination = '+14155557788', revision = revision + 1
               WHERE id = 'pn_vo_unrouted'`;
    await sql`
      INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, calls_per_minute,
                                                          daily_minutes_cap, updated_by)
      VALUES (${orgId}, true, ARRAY['1', '91'], 100, 1000, 'test')
    `;
    try {
      const forwarded = await post("answer", answerBody("CON-forward", unrouted));
      expect(forwarded.statusCode).toBe(200);
      expect(JSON.parse(forwarded.body)).toEqual([{
        action: "connect", from: unrouted.slice(1), timeout: 30, limit: 1800,
        endpoint: [{ type: "phone", number: "14155557788" }],
      }]);
      expect(await admission("CON-forward")).toMatchObject({ state: "refused", refusal_code: "number_not_routed" });
      // Vonage retrying the answer URL gets the same forward.
      expect((await post("answer", answerBody("CON-forward", unrouted))).body).toBe(forwarded.body);
    } finally {
      await sql`DELETE FROM organization_outbound_calling_policies WHERE org_id = ${orgId}`;
      await sql`UPDATE phone_numbers SET fallback_destination = '', revision = revision + 1 WHERE id = 'pn_vo_unrouted'`;
    }
  });

  it("does not answer while the address-trusted trunk is not ready, and commits nothing", async () => {
    trunkReady = false;
    const before = (await admissions()).length;
    const response = await post("answer", answerBody("CON-2"));
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("sip:");
    expect((await admissions()).length).toBe(before);
  });

  it("settles the call answered from the connect leg, and ends it from the caller's completed event", async () => {
    // The connect leg reports the leg into LiveKit; the conversation is shared with the caller's leg.
    const answered = await post("dial", { status: "answered", direction: "outbound", uuid: "leg-b", conversation_uuid: "CON-1", timestamp: "2026-09-29T10:00:00.000Z" });
    expect(answered.statusCode, answered.body).toBe(200);
    const row = (await admission("CON-1"))!;
    expect(row).toMatchObject({ state: "answered" });
    expect((await sql`SELECT status FROM calls WHERE id = ${row.call_id}`)[0]).toMatchObject({ status: "in-progress" });

    // The caller's leg starting or ringing says nothing; only a completed one that ran ends the call.
    expect((await post("event", { status: "ringing", direction: "inbound", uuid: "leg-a", conversation_uuid: "CON-1" })).statusCode).toBe(200);
    expect((await sql`SELECT status FROM calls WHERE id = ${row.call_id}`)[0]).toMatchObject({ status: "in-progress" });
    const ended = await post("event", { status: "completed", direction: "inbound", uuid: "leg-a", conversation_uuid: "CON-1", duration: "61", price: "0.0123", rate: "0.0123" });
    expect(ended.statusCode).toBe(200);
    expect((await sql`SELECT status, ended_reason FROM calls WHERE id = ${row.call_id}`)[0])
      .toMatchObject({ status: "ended", ended_reason: "carrier_completed" });
    // Vonage delivering the same event again changes nothing.
    expect((await post("event", { status: "completed", direction: "inbound", uuid: "leg-a", conversation_uuid: "CON-1", duration: "61", price: "0.0123", rate: "0.0123" })).statusCode).toBe(200);
  });

  it("settles a call whose leg into LiveKit never answered as never connected, and ignores what is not its own", async () => {
    expect((await post("answer", answerBody("CON-5"))).statusCode).toBe(200);
    // A completed caller leg that never ran does not end an unanswered call.
    expect((await post("event", { status: "completed", direction: "inbound", uuid: "leg-a5", conversation_uuid: "CON-5", duration: "0" })).statusCode).toBe(200);
    expect(await admission("CON-5")).toMatchObject({ state: "answer_requested" });
    expect((await post("dial", { status: "unanswered", direction: "outbound", uuid: "leg-b5", conversation_uuid: "CON-5" })).statusCode).toBe(200);
    expect(await admission("CON-5")).toMatchObject({ state: "answer_failed", failure_code: "carrier_reported_no_answer" });

    // A report for a conversation Acalys never admitted settles nothing.
    const before = await ledgerCount();
    expect((await post("dial", { status: "answered", direction: "outbound", uuid: "x", conversation_uuid: "CON-nope" })).statusCode).toBe(200);
    expect(await ledgerCount()).toBe(before);
    // Neither does a leg going the wrong way for its route, or an unrecognised status.
    expect((await post("dial", { status: "answered", direction: "inbound", uuid: "x", conversation_uuid: "CON-5" })).statusCode).toBe(200);
    expect((await post("event", { status: "answered", direction: "inbound", uuid: "x", conversation_uuid: "CON-5" })).statusCode).toBe(200);
    expect(await admission("CON-5")).toMatchObject({ state: "answer_failed" });
    // A body that is not an object, or names no conversation, is not a callback.
    expect((await post("dial", { status: "answered" })).statusCode).toBe(403);
  });

  it("prices a call once, as the sum of what its legs reported, after they have had time to", async () => {
    const call = (await admission("CON-1"))!;
    // The caller's leg reported 0.0123 above. The leg Acalys' NCCO connected into LiveKit costs too.
    const leg = (uuid: string, price: unknown, conversation = "CON-1") => post("dial", {
      status: "completed", direction: "outbound", uuid, conversation_uuid: conversation, duration: "61", price, rate: "0.0050",
    });
    expect((await leg("leg-b", "0.0050")).statusCode).toBe(200);
    expect((await leg("leg-b", "0.0050")).statusCode).toBe(200);
    // Not a price: never kept. A leg of no call Acalys admitted is acknowledged, not kept.
    expect((await leg("leg-junk", "free")).statusCode).toBe(200);
    expect((await leg("leg-neg", "-1.0")).statusCode).toBe(200);
    expect((await leg("leg-stranger", "9.0000", "CON-stranger-2")).statusCode).toBe(200);
    const parts = await sql`SELECT provider_leg_id, cost_micros::int AS micros, currency FROM call_carrier_cost_parts
                            WHERE call_id = ${call.call_id} ORDER BY provider_leg_id`;
    expect(parts).toEqual([
      { provider_leg_id: "leg-a", micros: 12_300, currency: "EUR" },
      { provider_leg_id: "leg-b", micros: 5_000, currency: "EUR" },
    ]);

    const facts = app.get(CarrierCallFactsService);
    await facts.sweep(50);
    // Too soon after the call ended: the legs may still be reporting.
    expect((await sql`SELECT cost_state FROM call_carrier_facts WHERE call_id = ${call.call_id}`)[0]).toMatchObject({ cost_state: "pending" });
    await sql`UPDATE call_carrier_facts SET next_fetch_at = clock_timestamp() - interval '1 second' WHERE call_id = ${call.call_id}`;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 });
    try {
      await facts.sweep(50);
    } finally {
      vi.useRealTimers();
    }
    expect((await sql`SELECT cost_state, cost_micros::int AS micros, cost_currency FROM call_carrier_facts WHERE call_id = ${call.call_id}`)[0])
      .toEqual({ cost_state: "priced", micros: 17_300, cost_currency: "EUR" });

    // A settled price is final: a leg that reports late is kept as evidence, and changes nothing.
    await leg("leg-late", "1.0000");
    expect((await sql`SELECT cost_micros::int AS micros FROM call_carrier_facts WHERE call_id = ${call.call_id}`)[0]).toEqual({ micros: 17_300 });
  });
});
