import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { env } from "../../src/config/env.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
import { LiveKitSipIpTrunkService } from "../../src/modules/telephony/livekit-sip-ip-trunk.service.js";
import { CarrierWebhookNonceService } from "../../src/modules/calls/inbound/carrier-webhook-nonce.service.js";
import { VobizCarrierEventsController } from "../../src/modules/calls/inbound/vobiz-carrier-events.controller.js";
import type { VobizLiveCallLookup } from "../../src/modules/telephony/providers/vobiz/vobiz-calls.js";
import {
  INBOUND_TELEPHONY_TRANSPORT,
  type InboundAnswerPlan,
} from "../../src/modules/calls/inbound/inbound-telephony-transport.js";

const AUTH_ID = "MA_PU0XU668";
const AUTH_TOKEN = "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM";

describe.sequential("Vobiz inbound calls", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let orgId: string;
  let previousBase: string | undefined;
  let installed = true;
  let trunkReady = true;
  const live = new Map<string, VobizLiveCallLookup>();
  const applicationId = "tcapp_vobiz_fixture";
  const accountId = "telacct_vobiz_inbound";
  const sipBindingId = "lksip_vobiz_fixture";
  const routedNumber = "+918012345678";
  const unroutedNumber = "+918012345679";
  const caller = "+919812345678";
  let nonceCounter = 10_000_000_000_000_000_000n;

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const base = () => env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/$/, "");
  const nextNonce = () => String(++nonceCounter);

  /** A request exactly as Vobiz sends it: a form, signed V3 over the canonical URL and a nonce only. */
  function post(route: "answer" | "hangup" | "dial", params: Record<string, string>, options: {
    token?: string; application?: string; nonce?: string; unsigned?: boolean;
  } = {}) {
    const application = options.application ?? applicationId;
    const path = `/carrier/vobiz/events/${application}/${route}`;
    const requestNonce = options.nonce ?? nextNonce();
    const signature = createHmac("sha256", options.token ?? AUTH_TOKEN).update(`${base()}${path}.${requestNonce}`).digest("base64");
    return inject({
      method: "POST",
      url: path,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(options.unsigned ? {} : { "x-vobiz-signature-v3": signature, "x-vobiz-signature-v3-nonce": requestNonce }),
      },
      payload: new URLSearchParams(params).toString(),
    });
  }

  const startApp = (callId: string, to = routedNumber) => ({
    CallUUID: callId, From: caller.slice(1), To: to, Direction: "inbound", Event: "StartApp", CallStatus: "in-progress",
  });
  /** What Vobiz's API says about a call ringing on this account. */
  const liveInbound = (callId: string, to = routedNumber) =>
    live.set(callId, { kind: "live", call: { direction: "inbound", from: caller, to, status: "in-progress" } });
  const admissions = () => sql<Array<Record<string, any>>>`SELECT * FROM inbound_call_admissions ORDER BY received_at`;
  const ledgerCount = async () => (await sql`SELECT count(*)::int AS n FROM carrier_webhook_events`)[0]!.n as number;

  beforeAll(async () => {
    previousBase = process.env.TELEPHONY_PUBLIC_BASE_URL;
    process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase || "https://carrier.acalys.test";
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
        'platform.sip.livekit.cloud', 'acalys-vobiz-fixture', 'c', 'i', 't', 1,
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
      async (bindingId: string, trustKey: string) => trunkReady && bindingId === sipBindingId && trustKey === "carrier:vobiz";
    app.get(VobizCarrierEventsController).liveCalls = () => ({
      liveCall: async (id: string) => live.get(id) ?? { kind: "not_live" },
    });

    const owner = await signup(app, "vobiz-inbound@example.test", "Vobiz Inbound");
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: owner.cookie }, payload: { name: "Vobiz Answerer" },
    });
    const assistantId = json<any>(created).id;
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie: owner.cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    orgId = owner.body.organization.id;

    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ authId: AUTH_ID, authToken: AUTH_TOKEN }), telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name,
        secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'vobiz', 'Vobiz', 'vobiz',
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO telephony_carrier_applications (
        id, org_id, provider_key, telephony_provider_account_id, desired_revision, observed_revision, status, remote_application_id
      ) VALUES (${applicationId}, ${orgId}, 'vobiz', ${accountId}, 'r1', 'r1', 'ready', '20577609616603585')
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, inbound_assistant_id, telephony_provider_account_id)
      VALUES ('pn_vobiz_routed', ${orgId}, 'vobiz', ${routedNumber}, 'Vobiz line', 'requires_setup', ${assistantId}, ${accountId}),
             ('pn_vobiz_unrouted', ${orgId}, 'vobiz', ${unroutedNumber}, 'Unrouted', 'requires_setup', NULL, ${accountId})
    `;
  });

  beforeEach(() => {
    installed = true;
    trunkReady = true;
  });

  afterAll(async () => {
    if (previousBase === undefined) delete process.env.TELEPHONY_PUBLIC_BASE_URL;
    else process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase;
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("answers a signed, API-confirmed inbound call with XML that dials the frozen room without credentials", async () => {
    liveInbound("vobiz-call-1");
    const nonce = nextNonce();
    const response = await post("answer", startApp("vobiz-call-1"), { nonce });
    expect(response.statusCode, response.body).toBe(200);
    const [admission] = await admissions();
    expect(admission).toMatchObject({ provider: "vobiz", provider_call_id: "vobiz-call-1", state: "answer_requested" });
    expect(response.headers["content-type"]).toContain("application/xml");
    expect(response.body).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response>'
      + `<Dial callbackUrl="${base()}/carrier/vobiz/events/${applicationId}/dial" callbackMethod="POST" timeout="30">`
      + `<User>sip:room-${admission!.call_id}@sip.acalys.test;transport=tcp</User></Dial></Response>`,
    );
    expect(response.body).not.toContain("test-sip-password");
    const [ledger] = await sql`SELECT event_kind, identity_source, outcome FROM carrier_webhook_events WHERE provider = 'vobiz'`;
    expect(ledger).toMatchObject({ event_kind: "inbound_call", identity_source: "canonical_digest", outcome: "answer_requested" });
    const [nonceRow] = await sql`SELECT provider, account_identifier, nonce FROM carrier_webhook_nonces WHERE nonce = ${nonce}`;
    expect(nonceRow).toEqual({ provider: "vobiz", account_identifier: AUTH_ID, nonce });

    // Vobiz redelivering the same request (same nonce, same form) replays the same decision.
    const again = await post("answer", startApp("vobiz-call-1"), { nonce });
    expect(again.body).toContain(`sip:room-${admission!.call_id}@`);
    // A retry Vobiz signs afresh is the same event too.
    const resigned = await post("answer", startApp("vobiz-call-1"));
    expect(resigned.body).toContain(`sip:room-${admission!.call_id}@`);
    expect(await admissions()).toHaveLength(1);
  });

  it("refuses a genuine signature reused on a body someone else wrote, leaving nothing behind", async () => {
    liveInbound("vobiz-call-1");
    liveInbound("vobiz-forged", unroutedNumber);
    const nonce = nextNonce();
    expect((await post("answer", startApp("vobiz-call-1"), { nonce })).statusCode).toBe(200);
    const before = (await admissions()).length;
    const ledgerBefore = await ledgerCount();
    const reused = await post("answer", startApp("vobiz-forged"), { nonce });
    expect(reused.statusCode).toBe(403);
    expect(reused.body).toBe("forbidden");
    expect((await admissions()).length).toBe(before);
    expect(await ledgerCount()).toBe(ledgerBefore);
  });

  it("refuses a form Vobiz's API does not confirm, and does not answer a call no longer live", async () => {
    const ledgerBefore = await ledgerCount();
    const before = (await admissions()).length;
    // Signed, but the call it names is ringing a different number than the form claims.
    live.set("vobiz-call-mismatch", { kind: "live", call: { direction: "inbound", from: caller, to: "+918000000000", status: "in-progress" } });
    expect((await post("answer", startApp("vobiz-call-mismatch"))).statusCode).toBe(403);
    live.set("vobiz-call-placed", { kind: "live", call: { direction: "outbound", from: caller, to: routedNumber, status: "in-progress" } });
    expect((await post("answer", startApp("vobiz-call-placed"))).statusCode).toBe(403);
    // Gone before we were asked: declined, never admitted.
    const gone = await post("answer", startApp("vobiz-call-gone"));
    expect(gone.statusCode).toBe(200);
    expect(gone.body).toContain('<Hangup reason="rejected"/>');
    // Vobiz's API unreachable: no decision, no instruction.
    live.set("vobiz-call-unknown", { kind: "unavailable" });
    expect((await post("answer", startApp("vobiz-call-unknown"))).statusCode).toBe(503);
    expect((await admissions()).length).toBe(before);
    expect(await ledgerCount()).toBe(ledgerBefore);
  });

  it("does not answer while the address-trusted trunk is not ready, and commits nothing", async () => {
    trunkReady = false;
    liveInbound("vobiz-call-2");
    const before = (await admissions()).length;
    const response = await post("answer", startApp("vobiz-call-2"));
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("<Response");
    expect((await admissions()).length).toBe(before);
  });

  it("settles the call answered from the dial callback, and ends it only once Vobiz no longer has it live", async () => {
    expect((await post("dial", { Event: "DialAnswer", DialAction: "answer", DialALegUUID: "vobiz-call-1", DialBLegUUID: "b-1" })).statusCode).toBe(200);
    const [answered] = await admissions();
    expect(answered).toMatchObject({ state: "answered" });
    expect((await sql`SELECT status FROM calls WHERE id = ${answered!.call_id}`)[0]).toMatchObject({ status: "in-progress" });

    const hangup = { CallUUID: "vobiz-call-1", Event: "Hangup", HangupCause: "NORMAL_CLEARING", CallStatus: "completed" };
    // Still live per the API: a race or a forgery, either way not yet.
    expect((await post("hangup", hangup)).statusCode).toBe(503);
    expect((await sql`SELECT status FROM calls WHERE id = ${answered!.call_id}`)[0]).toMatchObject({ status: "in-progress" });
    live.delete("vobiz-call-1");
    expect((await post("hangup", hangup)).statusCode).toBe(200);
    expect((await sql`SELECT status, ended_reason FROM calls WHERE id = ${answered!.call_id}`)[0])
      .toMatchObject({ status: "ended", ended_reason: "carrier_completed" });
  });

  it("settles a call whose leg into LiveKit failed before connecting as never connected", async () => {
    liveInbound("vobiz-call-5");
    expect((await post("answer", startApp("vobiz-call-5"))).statusCode).toBe(200);
    expect((await post("dial", { Event: "DialHangup", DialAction: "hangup", DialALegUUID: "vobiz-call-5", DialBLegHangupCause: "NO_ANSWER" })).statusCode)
      .toBe(200);
    expect((await admissions()).find((row) => row.provider_call_id === "vobiz-call-5")).toMatchObject({ state: "answer_failed" });
  });

  it("refuses unrouted numbers, unsigned callbacks, forgeries and other applications alike", async () => {
    liveInbound("vobiz-call-3", unroutedNumber);
    const unrouted = await post("answer", startApp("vobiz-call-3", unroutedNumber));
    expect(unrouted.statusCode).toBe(200);
    expect(unrouted.body).toContain('<Hangup reason="rejected"/>');

    const before = (await admissions()).length;
    const ledgerBefore = await ledgerCount();
    const noncesBefore = (await sql`SELECT count(*)::int AS n FROM carrier_webhook_nonces`)[0]!.n;
    liveInbound("vobiz-forged-2");
    const unsigned = await post("answer", startApp("vobiz-forged-2"), { unsigned: true });
    const forged = await post("answer", startApp("vobiz-forged-2"), { token: "someone-elses-token" });
    const elsewhere = await post("answer", startApp("vobiz-forged-2"), { application: "tcapp_nobody" });
    for (const response of [unsigned, forged, elsewhere]) expect(response.statusCode).toBe(403);
    expect(new Set([unsigned.body, forged.body, elsewhere.body]).size).toBe(1);
    expect((await admissions()).length).toBe(before);
    expect(await ledgerCount()).toBe(ledgerBefore);
    // A request that did not verify claims no nonce either.
    expect((await sql`SELECT count(*)::int AS n FROM carrier_webhook_nonces`)[0]!.n).toBe(noncesBefore);
  });

  it("forgets nonces only after their retention", async () => {
    const nonces = app.get(CarrierWebhookNonceService);
    await sql`UPDATE carrier_webhook_nonces SET first_seen_at = now() - interval '100 days', retain_until = now() - interval '1 day'
               WHERE nonce = (SELECT nonce FROM carrier_webhook_nonces ORDER BY first_seen_at LIMIT 1)`;
    const total = (await sql`SELECT count(*)::int AS n FROM carrier_webhook_nonces`)[0]!.n;
    expect(await nonces.purgeExpired(10)).toBe(1);
    expect((await sql`SELECT count(*)::int AS n FROM carrier_webhook_nonces`)[0]!.n).toBe(total - 1);
    expect(await nonces.purgeExpired(10)).toBe(0);
    await expect(sql`INSERT INTO carrier_webhook_nonces (provider, account_identifier, nonce, request_digest, retain_until)
                     VALUES ('vobiz', 'MA_X', 'n1', 'not-a-digest', now() + interval '1 day')`).rejects.toMatchObject({ code: "23514" });
  });
});
