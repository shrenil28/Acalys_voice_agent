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
import { plivoSignatureBase } from "../../src/modules/telephony/providers/plivo/plivo-webhook.adapter.js";
import {
  INBOUND_TELEPHONY_TRANSPORT,
  type InboundAnswerPlan,
} from "../../src/modules/calls/inbound/inbound-telephony-transport.js";

const AUTH_ID = "MA2025RK4E639VJFZAGV";
const AUTH_TOKEN = "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM";

describe.sequential("Plivo inbound calls", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let orgId: string;
  let previousBase: string | undefined;
  let installed = true;
  const applicationId = "tcapp_plivo_fixture";
  const accountId = "telacct_plivo_inbound";
  const routedNumber = "+918012345678";
  const unroutedNumber = "+918012345679";
  let nonce = 0;

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const base = () => env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/$/, "");

  /** A request exactly as Plivo sends it: a form, signed V3 over the canonical URL, params and a nonce. */
  function post(route: "answer" | "hangup" | "dial", params: Record<string, string>, options: { token?: string; application?: string } = {}) {
    const application = options.application ?? applicationId;
    const path = `/carrier/plivo/events/${application}/${route}`;
    const requestNonce = `nonce-${++nonce}`;
    const signature = createHmac("sha256", options.token ?? AUTH_TOKEN)
      .update(plivoSignatureBase(`${base()}${path}`, params, requestNonce)).digest("base64");
    return inject({
      method: "POST",
      url: path,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-plivo-signature-v3": signature,
        "x-plivo-signature-v3-nonce": requestNonce,
      },
      payload: new URLSearchParams(params).toString(),
    });
  }

  const ringing = (callId: string, to = routedNumber) => ({
    CallUUID: callId, From: "919812345678", To: to.replace("+", ""), Direction: "inbound", CallStatus: "ringing", Event: "StartApp",
  });
  const admissions = () => sql<Array<Record<string, any>>>`SELECT * FROM inbound_call_admissions ORDER BY received_at`;

  beforeAll(async () => {
    previousBase = process.env.TELEPHONY_PUBLIC_BASE_URL;
    process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase || "https://carrier.acalys.test";
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });

    const sipBindingId = "lksip_plivo_fixture";
    await sql`
      INSERT INTO livekit_sip_bindings (
        id, org_id, project_source, project_credential_id, project_server_url,
        sip_endpoint_host, sip_username, sip_password_ciphertext, sip_password_iv,
        sip_password_tag, sip_password_key_version, desired_revision,
        remote_inbound_trunk_id, remote_dispatch_rule_id, observed_revision,
        secret_generation, remote_secret_generation, status
      ) VALUES (
        ${sipBindingId}, NULL, 'platform', NULL, 'wss://platform.livekit.cloud',
        'platform.sip.livekit.cloud', 'acalys-plivo-fixture', 'c', 'i', 't', 1,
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

    const owner = await signup(app, "plivo-inbound@example.test", "Plivo Inbound");
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: owner.cookie }, payload: { name: "Plivo Answerer" },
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
      ) VALUES (${accountId}, ${orgId}, 'plivo', 'Plivo', 'plivo',
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO telephony_carrier_applications (
        id, org_id, provider_key, telephony_provider_account_id, desired_revision, observed_revision, status, remote_application_id
      ) VALUES (${applicationId}, ${orgId}, 'plivo', ${accountId}, 'r1', 'r1', 'ready', '20372631212782780')
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, inbound_assistant_id, telephony_provider_account_id)
      VALUES ('pn_plivo_routed', ${orgId}, 'plivo', ${routedNumber}, 'Plivo line', 'requires_setup', ${assistantId}, ${accountId}),
             ('pn_plivo_unrouted', ${orgId}, 'plivo', ${unroutedNumber}, 'Unrouted', 'requires_setup', NULL, ${accountId})
    `;
  });

  beforeEach(() => { installed = true; });

  afterAll(async () => {
    if (previousBase === undefined) delete process.env.TELEPHONY_PUBLIC_BASE_URL;
    else process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase;
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("answers a signed inbound call with XML that dials the frozen room, once the decision is committed", async () => {
    const response = await post("answer", ringing("plivo-call-1"));
    expect(response.statusCode, response.body).toBe(200);
    const [admission] = await admissions();
    expect(admission).toMatchObject({ provider: "plivo", provider_call_id: "plivo-call-1", state: "answer_requested" });
    expect(response.headers["content-type"]).toContain("application/xml");
    expect(response.body).toContain(`<Dial callbackUrl="${base()}/carrier/plivo/events/${applicationId}/dial" callbackMethod="POST" timeout="30">`);
    expect(response.body).toContain(`<User sipAuthUsername="acalys-test" sipAuthPassword="test-sip-password">sip:room-${admission!.call_id}@sip.acalys.test;transport=tcp</User>`);
    const [ledger] = await sql`SELECT event_kind, identity_source, outcome FROM carrier_webhook_events WHERE provider = 'plivo'`;
    expect(ledger).toMatchObject({ event_kind: "inbound_call", identity_source: "canonical_digest", outcome: "answer_requested" });

    // A redelivery replays the same decision: the same room, no second admission.
    const again = await post("answer", ringing("plivo-call-1"));
    expect(again.body).toContain(`sip:room-${admission!.call_id}@`);
    expect(await admissions()).toHaveLength(1);
  });

  it("settles the call answered from the dial callback, and ended from the hangup URL", async () => {
    expect((await post("dial", { DialAction: "answer", DialALegUUID: "plivo-call-1", DialBLegUUID: "b-1", DialBLegStatus: "answer" })).statusCode).toBe(200);
    const [answered] = await admissions();
    expect(answered).toMatchObject({ state: "answered" });
    expect((await sql`SELECT status FROM calls WHERE id = ${answered!.call_id}`)[0]).toMatchObject({ status: "in-progress" });

    expect((await post("hangup", { CallUUID: "plivo-call-1", CallStatus: "completed", Duration: "70", BillDuration: "60", HangupCauseCode: "4000" })).statusCode)
      .toBe(200);
    expect((await sql`SELECT status, ended_reason FROM calls WHERE id = ${answered!.call_id}`)[0])
      .toMatchObject({ status: "ended", ended_reason: "carrier_completed" });
  });

  it("refuses without answering: unrouted numbers, unknown numbers, and a deployment that cannot carry calls", async () => {
    const unrouted = await post("answer", ringing("plivo-call-2", unroutedNumber));
    expect(unrouted.statusCode).toBe(200);
    expect(unrouted.body).toContain('<Hangup reason="rejected"/>');
    const unknown = await post("answer", ringing("plivo-call-3", "+918000000000"));
    expect(unknown.body).toContain('<Hangup reason="rejected"/>');
    expect((await admissions()).some((row) => row.provider_call_id === "plivo-call-3")).toBe(false);
    installed = false;
    const down = await post("answer", ringing("plivo-call-4"));
    expect(down.statusCode).toBe(503);
    expect(down.body).not.toContain("<Response");
  });

  it("settles a call whose leg into LiveKit failed unanswered as never connected", async () => {
    await post("answer", ringing("plivo-call-5"));
    expect((await post("dial", { DialAction: "hangup", DialALegUUID: "plivo-call-5", DialBLegUUID: "" })).statusCode).toBe(200);
    expect((await admissions()).find((row) => row.provider_call_id === "plivo-call-5")).toMatchObject({ state: "answer_failed" });
  });

  it("rejects forgeries and requests for an application that is not this account's, leaving nothing behind", async () => {
    const before = (await admissions()).length;
    const ledgerBefore = (await sql`SELECT count(*)::int AS n FROM carrier_webhook_events`)[0]!.n;
    const forged = await post("answer", ringing("plivo-forged"), { token: "someone-elses-token" });
    const elsewhere = await post("answer", ringing("plivo-elsewhere"), { application: "tcapp_nobody" });
    const tampered = await inject({
      method: "POST", url: `/carrier/plivo/events/${applicationId}/answer`,
      headers: { "content-type": "application/x-www-form-urlencoded", "x-plivo-signature-v3": "AAAA", "x-plivo-signature-v3-nonce": "n" },
      payload: new URLSearchParams(ringing("plivo-tampered")).toString(),
    });
    for (const response of [forged, elsewhere, tampered]) expect(response.statusCode).toBe(403);
    expect(new Set([forged.body, elsewhere.body, tampered.body]).size).toBe(1);
    expect((await admissions()).length).toBe(before);
    expect((await sql`SELECT count(*)::int AS n FROM carrier_webhook_events`)[0]!.n).toBe(ledgerBefore);
  });
});
