import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { phoneNumberSecretAad } from "../../src/modules/phone-numbers/phone-number-secret.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
import { twilioSignatureBase } from "../../src/modules/calls/inbound/twilio-inbound.adapter.js";
import { InboundCallbackService } from "../../src/modules/calls/inbound/inbound-callback.service.js";
import { CarrierWebhookController } from "../../src/modules/calls/inbound/carrier-webhook.controller.js";
import { CarrierEventLedgerService } from "../../src/modules/calls/inbound/carrier-event-ledger.service.js";
import { CarrierCallFactsService } from "../../src/modules/telephony/carrier-call-facts.service.js";
import { carrierCallFactsFactory } from "../../src/modules/telephony/providers/telephony-provider-adapters.js";
import type { CarrierCallLookup } from "../../src/modules/telephony/providers/carrier-call-facts.port.js";
import {
  INBOUND_TELEPHONY_TRANSPORT, UnavailableInboundTelephonyTransport,
  type InboundAnswerPlan, type InboundTelephonyTransport,
} from "../../src/modules/calls/inbound/inbound-telephony-transport.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";

/**
 * The carrier ingress, as an HTTP boundary.
 *
 * Two different failures are guarded here, and they are not the same shape.
 *
 * A forged webhook that is merely refused LATER has still written a record of a call that never
 * happened -- and on a system that bills per call, that record is the damage. So the assertions
 * about invalid signatures are about the ABSENCE of writes, not about the status code.
 *
 * A valid webhook answered too eagerly connects and bills a caller. So the assertions about the
 * answering path are about what was committed BEFORE the response was produced.
 */

const ACCOUNT_SID = "AC00000000000000000000000000000001";
const AUTH_TOKEN = "12345678901234567890123456789012";
const BASE_URL = "https://carrier.acalys.test";

describe.sequential("carrier webhook boundary", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let encryption: EncryptionService;
  let cookie: string;
  let orgId: string;
  let assistantId: string;
  let phoneNumberId: string;
  let telephonyProviderAccountId: string;
  let previousBase: string | undefined;
  /**
   * A media binding for the admission to freeze.
   *
   * Admission now records WHICH LiveKit trunk a call was admitted against, in the same
   * transaction -- so a crash before the answer cannot let a retry resolve the organization's
   * current project instead. This suite is about the HTTP boundary rather than the media path,
   * so the row is inserted directly rather than provisioned.
   */
  let sipBindingId: string;

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);

  const routePath = () => `/carrier/twilio/voice/${phoneNumberId}`;

  const sign = (params: Record<string, string>, url = `${BASE_URL}${routePath()}`, token = AUTH_TOKEN) =>
    createHmac("sha1", token).update(Buffer.from(twilioSignatureBase(url, params), "utf8")).digest("base64");

  const post = (params: Record<string, string>, signature: string, headers: Record<string, string> = {}) =>
    inject({
      method: "POST",
      url: routePath(),
      headers: { "x-twilio-signature": signature, "content-type": "application/x-www-form-urlencoded", ...headers },
      payload: new URLSearchParams(params).toString(),
    });

  /**
   * A transport that can carry a call, so the answering assertions stay meaningful.
   *
   * The production default refuses, which is the point of the boundary -- but a suite that only
   * ever saw the refusal would stop testing admission, replay and `answer_requested` entirely.
   * Injected by replacing the container's instance, the same seam the embedding provider uses.
   */
  const readyTransport: InboundTelephonyTransport = {
    kind: "test-ready",
    isInstalled: () => true,
    bindingForNewCall: async () => ({ bindingId: sipBindingId }),
    // The REAL lock and revalidation, against a fixture binding that is genuinely ready. A stub
    // returning `true` would have made this suite pass with the serialization removed.
    lockForAdmissionTx: (tx, bindingId) =>
      app.get(LiveKitSipBindingService).lockForAdmissionTx(tx, bindingId),
    /**
     * Freezes a room the way the real transport does, minus the binding.
     *
     * The room name is stable per Call rather than random, so the retry assertions below are
     * assertions about the SAME room rather than about a coincidence.
     */
    freezeTx: async (_tx, { callId }) => ({
      kind: "sip",
      roomName: `room-${callId}`,
      endpointHost: "sip.acalys.test",
      username: "acalys-test",
      password: "test-sip-password",
      bindingId: "lksip_test",
    }),
    buildAnswer: (target): InboundAnswerPlan => ({
      kind: "sip",
      uri: `sip:${target.roomName}@${target.endpointHost};transport=tcp`,
      username: target.username,
      password: target.password,
      headers: {},
    }),
  };

  /**
   * Swap the container's transport for the duration of one test.
   *
   * The methods are copied EXPLICITLY and bound, not spread. `Object.assign` takes only own
   * enumerable properties, and a class instance keeps its methods on the prototype -- so
   * spreading `UnavailableInboundTelephonyTransport` would silently leave the previous
   * `isReady` in place and the test would pass against the wrong transport.
   */
  const withTransport = async <T>(transport: InboundTelephonyTransport, run: () => Promise<T>): Promise<T> => {
    const container = app.get<Record<string, unknown>>(INBOUND_TELEPHONY_TRANSPORT);
    const original = {
      isInstalled: container.isInstalled,
      bindingForNewCall: container.bindingForNewCall,
      lockForAdmissionTx: container.lockForAdmissionTx,
      freezeTx: container.freezeTx,
      buildAnswer: container.buildAnswer,
      kind: container.kind,
    };
    container.isInstalled = () => transport.isInstalled();
    container.bindingForNewCall = (input: Parameters<InboundTelephonyTransport["bindingForNewCall"]>[0]) =>
      transport.bindingForNewCall(input);
    container.lockForAdmissionTx = (
      tx: Parameters<InboundTelephonyTransport["lockForAdmissionTx"]>[0],
      bindingId: string,
    ) => transport.lockForAdmissionTx(tx, bindingId);
    container.freezeTx = (
      tx: Parameters<InboundTelephonyTransport["freezeTx"]>[0],
      input: Parameters<InboundTelephonyTransport["freezeTx"]>[1],
    ) => transport.freezeTx(tx, input);
    container.buildAnswer = (target: Parameters<InboundTelephonyTransport["buildAnswer"]>[0]) =>
      transport.buildAnswer(target);
    container.kind = transport.kind;
    try {
      return await run();
    } finally {
      Object.assign(container, original);
    }
  };

  const admissionRows = () => sql<Array<{ n: string }>>`
    SELECT count(*)::text AS n FROM inbound_call_admissions
  `;
  const callRows = () => sql<Array<{ n: string }>>`SELECT count(*)::text AS n FROM calls`;

  beforeAll(async () => {
    previousBase = process.env.TELEPHONY_PUBLIC_BASE_URL;
    process.env.TELEPHONY_PUBLIC_BASE_URL = BASE_URL;

    await recreateTestDatabase();
    app = await createIntegrationApp();
    encryption = app.get(EncryptionService);
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });

    sipBindingId = `lksip_carrier${Date.now()}`;
    await sql`
      INSERT INTO livekit_sip_bindings (
        id, org_id, project_source, project_credential_id, project_server_url,
        sip_endpoint_host, sip_username, sip_password_ciphertext, sip_password_iv,
        sip_password_tag, sip_password_key_version, desired_revision,
        remote_inbound_trunk_id, remote_dispatch_rule_id, observed_revision,
        secret_generation, remote_secret_generation, status
      ) VALUES (
        ${sipBindingId}, NULL, 'platform', NULL, 'wss://platform.livekit.cloud',
        'platform.sip.livekit.cloud', 'acalys-carrier-fixture', 'c', 'i', 't', 1,
        'fixture-revision', 'ST_fixture', 'SDR_fixture', 'fixture-revision', 1, 1, 'ready'
      )
    `;

    const owner = await signup(app, "carrier-owner@example.com", "Carrier Org");
    cookie = owner.cookie;

    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Carrier Answerer" },
    });
    assistantId = json<any>(created).id;
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    const [owned] = await sql<{ org_id: string }[]>`SELECT org_id FROM assistants WHERE id = ${assistantId}`;
    orgId = owned!.org_id;

    /**
     * This suite runs with a transport that CAN carry a call.
     *
     * The production default refuses, and the block at the end of this file asserts exactly
     * that. Everything else here is about admission, replay and the answering boundary, none of
     * which would be exercised at all if every request stopped at the readiness gate.
     */
    const containerTransport = app.get<Record<string, unknown>>(INBOUND_TELEPHONY_TRANSPORT);
    containerTransport.isInstalled = () => readyTransport.isInstalled();
    containerTransport.bindingForNewCall = (input: Parameters<InboundTelephonyTransport["bindingForNewCall"]>[0]) =>
      readyTransport.bindingForNewCall(input);
    containerTransport.lockForAdmissionTx = (
      tx: Parameters<InboundTelephonyTransport["lockForAdmissionTx"]>[0],
      bindingId: string,
    ) => readyTransport.lockForAdmissionTx(tx, bindingId);
    containerTransport.freezeTx = (
      tx: Parameters<InboundTelephonyTransport["freezeTx"]>[0],
      input: Parameters<InboundTelephonyTransport["freezeTx"]>[1],
    ) => readyTransport.freezeTx(tx, input);
    containerTransport.buildAnswer = (target: Parameters<InboundTelephonyTransport["buildAnswer"]>[0]) =>
      readyTransport.buildAnswer(target);
    containerTransport.kind = readyTransport.kind;

    phoneNumberId = `pn_carrier${Date.now()}`;
    telephonyProviderAccountId = `telacct_carrier${Date.now()}`;
    const sealed = encryption.encrypt(
      JSON.stringify({ accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN }),
      telephonyProviderAccountSecretAad(orgId, telephonyProviderAccountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name,
        secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (
        ${telephonyProviderAccountId}, ${orgId}, 'twilio', 'Carrier fixture', 'carrier fixture',
        ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion}
      )
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status,
                                 inbound_assistant_id, telephony_provider_account_id)
      VALUES (${phoneNumberId}, ${orgId}, 'twilio', '+14155551000', 'Carrier line', 'requires_setup',
              ${assistantId}, ${telephonyProviderAccountId})
    `;
  });

  afterAll(async () => {
    if (previousBase === undefined) delete process.env.TELEPHONY_PUBLIC_BASE_URL;
    else process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase;
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  describe("a request that cannot prove it is Twilio writes nothing", () => {
    const unauthenticated = async (
      params: Record<string, string>,
      signature: string,
      headers: Record<string, string> = {},
    ) => {
      const [beforeAdmissions] = await admissionRows();
      const [beforeCalls] = await callRows();
      const response = await post(params, signature, headers);
      const [afterAdmissions] = await admissionRows();
      const [afterCalls] = await callRows();

      expect(response.statusCode).toBe(403);
      // The point of the whole ordering: no admission, no Call. A forged webhook that merely
      // failed later would still have left a record of a call that never happened.
      expect(afterAdmissions!.n).toBe(beforeAdmissions!.n);
      expect(afterCalls!.n).toBe(beforeCalls!.n);
      // And no call-control instruction, so nothing can be answered by accident.
      expect(response.body).not.toContain("<Response>");
      return response;
    };

    it("refuses a forged signature", async () => {
      const params = { CallSid: `CA_forge${Date.now()}`, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      await unauthenticated(params, "not-a-real-signature");
    });

    it("refuses an absent signature", async () => {
      const params = { CallSid: `CA_none${Date.now()}`, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      await unauthenticated(params, "");
    });

    it("refuses a signature computed against a different URL", async () => {
      // The URL is part of what Twilio signs. Without this, a signature captured from any other
      // Acalys endpoint would authorise creating a Call.
      const params = { CallSid: `CA_url${Date.now()}`, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      await unauthenticated(params, sign(params, "https://carrier.acalys.test/carrier/twilio/status"));
    });

    it("cannot be redirected by forged forwarding headers", async () => {
      // The signed URL comes from deployment configuration, never from the request. If these
      // headers chose the verification target, an attacker could sign against a host they
      // control and have us verify their message instead of Twilio's.
      const params = { CallSid: `CA_fwd${Date.now()}`, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      await unauthenticated(params, sign(params, "https://attacker.example" + routePath()), {
        host: "attacker.example",
        "x-forwarded-host": "attacker.example",
        "x-forwarded-proto": "https",
      });
    });

    it("refuses a valid signature from the wrong Twilio account", async () => {
      // A valid signature proves an ACCOUNT, not an entitlement to this registration. Any
      // Twilio customer can sign a request; only the one that owns this number may drive it.
      const params = {
        CallSid: `CA_acct${Date.now()}`, To: "+14155551000", From: "+14155559999",
        AccountSid: "AC00000000000000000000000000000099",
      };
      await unauthenticated(params, sign(params));
    });

    it("refuses an unknown registration exactly as it refuses a bad signature", async () => {
      // Same status, same body. A different answer would tell an unauthenticated caller which
      // numbers this deployment serves.
      const params = { CallSid: `CA_unk${Date.now()}`, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      const response = await inject({
        method: "POST", url: "/carrier/twilio/voice/pn_does_not_exist",
        headers: { "x-twilio-signature": sign(params), "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams(params).toString(),
      });
      expect(response.statusCode).toBe(403);
      expect(response.body).toBe("forbidden");
    });
  });

  describe("validation covers every parameter Twilio sent", () => {
    it("includes fields this deployment does not parse", async () => {
      // Validating only `{CallSid, To, From}` would mean a request whose other parameters were
      // altered still verified -- and would break outright the day Twilio adds a field.
      const params = {
        CallSid: `CA_extra${Date.now()}`, To: "+14155551000", From: "+14155559999",
        AccountSid: ACCOUNT_SID, CallStatus: "ringing", Direction: "inbound",
        SomeFutureTwilioField: "a-value-nobody-here-knows-about",
      };
      const valid = await post(params, sign(params));
      expect(valid.statusCode).toBe(200);

      // Alter only the unknown field. The signature no longer matches, and it must be refused.
      const tampered = { ...params, CallSid: `CA_extra2${Date.now()}`, SomeFutureTwilioField: "changed" };
      const signature = sign({ ...tampered, SomeFutureTwilioField: "a-value-nobody-here-knows-about" });
      const response = await post(tampered, signature);
      expect(response.statusCode).toBe(403);
    });
  });

  describe("an authenticated call", () => {
    it("commits answer_requested BEFORE producing the answering instruction", async () => {
      const providerCallId = `CA_ok${Date.now()}`;
      const params = { CallSid: providerCallId, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      const response = await post(params, sign(params));

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/xml");

      const [row] = await sql<Array<{
        state: string;
        call_id: string | null;
        answer_requested_at: Date | null;
        snapshot_version: number | null;
        carrier_account_id: string | null;
        carrier_secret_version: number | null;
        caller_number: string | null;
        sip_binding_id: string | null;
      }>>`
        SELECT a.state, a.call_id, a.answer_requested_at,
               c.telephony_snapshot_version AS snapshot_version,
               c.telephony_provider_account_id AS carrier_account_id,
               c.telephony_provider_secret_version AS carrier_secret_version,
               c.caller_number, c.telephony_sip_binding_id AS sip_binding_id
          FROM inbound_call_admissions a
          JOIN calls c ON c.id = a.call_id
         WHERE a.provider = 'twilio' AND a.provider_call_id = ${providerCallId}
      `;
      // The commit happened before the body was produced, so by the time a response exists the
      // durable record already says we were about to ask.
      expect(row!.state).toBe("answer_requested");
      expect(row!.answer_requested_at).not.toBeNull();
      expect(row!.call_id).not.toBeNull();
      expect(row).toMatchObject({
        snapshot_version: 1,
        carrier_account_id: telephonyProviderAccountId,
        carrier_secret_version: 1,
        caller_number: "+14155559999",
        sip_binding_id: sipBindingId,
      });
    });

    it("never writes answered", async () => {
      // This process cannot know whether its own response arrived. `answered` means the carrier
      // proved it, and only a callback or reconciliation can.
      const [answered] = await sql<Array<{ n: string }>>`
        SELECT count(*)::text AS n FROM inbound_call_admissions WHERE state = 'answered'
      `;
      expect(answered!.n).toBe("0");
    });

    it("gives one Call to a retry of the same CallSid", async () => {
      // Twilio's retry carries a different idempotency token but the SAME CallSid, which is the
      // business identity. Two Calls for one caller is a double charge.
      const providerCallId = `CA_retry${Date.now()}`;
      const first = { CallSid: providerCallId, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      await post(first, sign(first));
      const retry = { ...first, From: "+14155558888", RetryCount: "1" };
      const second = await post(retry, sign(retry), { "i-twilio-idempotency-token": "a-different-token" });

      expect(second.statusCode).toBe(200);
      const [count] = await sql<Array<{ n: string }>>`
        SELECT count(*)::text AS n FROM inbound_call_admissions
         WHERE provider = 'twilio' AND provider_call_id = ${providerCallId}
      `;
      expect(count!.n).toBe("1");
      const [frozen] = await sql<Array<{ caller_number: string | null }>>`
        SELECT c.caller_number FROM calls c
        JOIN inbound_call_admissions a ON a.call_id = c.id
        WHERE a.provider = 'twilio' AND a.provider_call_id = ${providerCallId}
      `;
      expect(frozen!.caller_number).toBe("+14155559999");
    });
  });

  describe("a call that must not be answered", () => {
    it("rejects a number with nothing configured to answer it, without answering", async () => {
      const unrouted = `pn_unrouted${Date.now()}`;
      const sealed = encryption.encrypt(
        JSON.stringify({ accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN }),
        phoneNumberSecretAad(orgId, unrouted),
      );
      await sql`
        INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status,
                                   provider_secret_ciphertext, provider_secret_iv,
                                   provider_secret_tag, provider_secret_key_version)
        VALUES (${unrouted}, ${orgId}, 'twilio', '+14155551001', 'Unrouted', 'requires_setup',
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
      `;
      const path = `/carrier/twilio/voice/${unrouted}`;
      const params = { CallSid: `CA_unrouted${Date.now()}`, To: "+14155551001", From: "+14155559999", AccountSid: ACCOUNT_SID };
      const signature = createHmac("sha1", AUTH_TOKEN)
        .update(Buffer.from(twilioSignatureBase(`${BASE_URL}${path}`, params), "utf8")).digest("base64");

      const response = await inject({
        method: "POST", url: path,
        headers: { "x-twilio-signature": signature, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams(params).toString(),
      });

      expect(response.statusCode).toBe(200);
      // Exactly one call-control element, and it is Reject. Anything before it would answer --
      // and would connect and bill the very call being refused.
      expect(response.body).toContain('<Reject reason="rejected"/>');
      expect(response.body).not.toMatch(/<Say|<Play|<Pause|<Gather|<Dial/);
      const elements = [...response.body.matchAll(/<([A-Za-z]+)[\s/>]/g)].map((match) => match[1]);
      expect(elements.filter((name) => name !== "Response")).toEqual(["Reject"]);
    });
  });

  describe("forwarding a refused call to the number's fallback (T7 slice 2a)", () => {
    const FALLBACK = "+14155557777";
    let forwardNumberId: string;
    let forwardNumber: string;

    const sendVoice = async (callSid: string) => {
      const path = `/carrier/twilio/voice/${forwardNumberId}`;
      const params = { CallSid: callSid, To: forwardNumber, From: "+14155559999", AccountSid: ACCOUNT_SID };
      const signature = createHmac("sha1", AUTH_TOKEN)
        .update(Buffer.from(twilioSignatureBase(`${BASE_URL}${path}`, params), "utf8")).digest("base64");
      return inject({
        method: "POST", url: path,
        headers: { "x-twilio-signature": signature, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams(params).toString(),
      });
    };
    const sendCompleted = async (callSid: string, seconds: number) => {
      const path = `/carrier/twilio/status/${forwardNumberId}`;
      const params = { CallSid: callSid, CallStatus: "completed", CallDuration: String(seconds), AccountSid: ACCOUNT_SID, To: forwardNumber };
      const signature = createHmac("sha1", AUTH_TOKEN)
        .update(Buffer.from(twilioSignatureBase(`${BASE_URL}${path}`, params), "utf8")).digest("base64");
      return inject({
        method: "POST", url: path,
        headers: { "x-twilio-signature": signature, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams(params).toString(),
      });
    };
    const fallbackOf = async (callSid: string) => {
      const [row] = await sql<Array<Record<string, any>>>`
        SELECT state, refusal_code, fallback_state, fallback_code, fallback_destination, fallback_max_seconds,
               fallback_settled_seconds
          FROM inbound_call_admissions WHERE provider = 'twilio' AND provider_call_id = ${callSid}
      `;
      return row!;
    };
    const onlyElements = (body: string) =>
      [...body.matchAll(/<([A-Za-z]+)[\s/>]/g)].map((match) => match[1]).filter((name) => name !== "Response");

    beforeAll(async () => {
      forwardNumberId = `pn_forward${Date.now()}`;
      forwardNumber = "+14155551077";
      const sealed = encryption.encrypt(
        JSON.stringify({ accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN }),
        phoneNumberSecretAad(orgId, forwardNumberId),
      );
      // Unrouted on purpose: the refusal a fallback exists for.
      await sql`
        INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status,
                                   provider_secret_ciphertext, provider_secret_iv,
                                   provider_secret_tag, provider_secret_key_version, fallback_destination)
        VALUES (${forwardNumberId}, ${orgId}, 'twilio', ${forwardNumber}, 'Forwarding', 'requires_setup',
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion}, ${FALLBACK})
      `;
    });

    afterEach(async () => {
      await sql`DELETE FROM organization_outbound_calling_policies WHERE org_id = ${orgId}`;
    });

    it("refuses as before, and records why, while the organization may not dial out", async () => {
      const callSid = `CA_fwd_off${Date.now()}`;
      const response = await sendVoice(callSid);
      expect(response.statusCode).toBe(200);
      expect(onlyElements(response.body)).toEqual(["Reject"]);
      expect(await fallbackOf(callSid)).toMatchObject({
        state: "refused", refusal_code: "number_not_routed",
        fallback_state: "not_forwarded", fallback_code: "fallback_not_enabled", fallback_destination: null,
      });
    });

    it("forwards to the fallback, replays the same forward on a retry, and counts it against daily minutes", async () => {
      await sql`
        INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, calls_per_minute,
                                                            daily_minutes_cap, updated_by)
        VALUES (${orgId}, true, ARRAY['1'], 100, 45, 'test')
      `;
      const first = `CA_fwd_a${Date.now()}`;
      const response = await sendVoice(first);
      expect(response.statusCode).toBe(200);
      // One Dial to one Number, nothing before it: the caller hears ringing, then a person.
      expect(onlyElements(response.body)).toEqual(["Dial", "Number"]);
      expect(response.body).toContain(`<Number>${FALLBACK}</Number>`);
      expect(response.body).toContain('timeLimit="1800"');
      expect(response.body).toContain('answerOnBridge="true"');
      expect(await fallbackOf(first)).toMatchObject({
        fallback_state: "forwarded", fallback_destination: FALLBACK, fallback_max_seconds: 1800,
        fallback_settled_seconds: null,
      });

      // The carrier's retry gets the identical answer, and reserves nothing more.
      const retried = await sendVoice(first);
      expect(retried.body).toBe(response.body);

      // 30 reserved minutes of 45: a second forward does not fit, and is refused.
      const second = `CA_fwd_b${Date.now()}`;
      const refused = await sendVoice(second);
      expect(onlyElements(refused.body)).toEqual(["Reject"]);
      expect((await fallbackOf(second)).fallback_code).toBe("fallback_minutes_exhausted");

      // The first call really lasted 95 seconds: two minutes, so the next forward fits again.
      expect((await sendCompleted(first, 95)).statusCode).toBe(204);
      expect((await fallbackOf(first)).fallback_settled_seconds).toBe(95);
      // A redelivered or contradictory end cannot recount it.
      await sendCompleted(first, 9_000);
      expect((await fallbackOf(first)).fallback_settled_seconds).toBe(95);
      const third = `CA_fwd_c${Date.now()}`;
      expect(onlyElements((await sendVoice(third)).body)).toEqual(["Dial", "Number"]);
    });

    it("never forwards a caller to another number on Acalys, whoever owns it", async () => {
      await sql`
        INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, calls_per_minute,
                                                            daily_minutes_cap, updated_by)
        VALUES (${orgId}, true, ARRAY['1'], 100, 1000, 'test')
      `;
      const other = await signup(app, "fallback-loop@example.com", "Fallback Loop Org");
      expect(other.cookie).toBeTruthy();
      const [otherOrg] = await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'Fallback Loop Org'`;
      await sql`
        INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status)
        VALUES ('pn_loop_target', ${otherOrg!.id}, 'twilio', '+14155556666', 'Elsewhere', 'legacy')
      `;
      await sql`UPDATE phone_numbers SET fallback_destination = '+14155556666', revision = revision + 1
                 WHERE id = ${forwardNumberId}`;
      try {
        const callSid = `CA_fwd_loop${Date.now()}`;
        expect(onlyElements((await sendVoice(callSid)).body)).toEqual(["Reject"]);
        expect((await fallbackOf(callSid)).fallback_code).toBe("fallback_loop");
      } finally {
        await sql`UPDATE phone_numbers SET fallback_destination = ${FALLBACK}, revision = revision + 1
                   WHERE id = ${forwardNumberId}`;
      }
    });

    it("keeps a fallback decision and its settlement immutable in the database", async () => {
      const [row] = await sql<Array<{ id: string }>>`
        SELECT id FROM inbound_call_admissions WHERE fallback_state = 'forwarded' AND fallback_settled_seconds IS NOT NULL LIMIT 1
      `;
      await expect(sql`UPDATE inbound_call_admissions SET fallback_destination = '+14155550000' WHERE id = ${row!.id}`)
        .rejects.toThrow(/immutable/);
      await expect(sql`UPDATE inbound_call_admissions SET fallback_settled_seconds = 1 WHERE id = ${row!.id}`)
        .rejects.toThrow(/immutable/);
      await expect(sql`
        UPDATE inbound_call_admissions SET fallback_state = 'forwarded', fallback_destination = '+14155550000',
               fallback_max_seconds = 1800, fallback_decided_at = clock_timestamp()
         WHERE state <> 'refused' AND fallback_state IS NULL
      `).rejects.toThrow(/inbound_call_admissions_fallback_shape_chk/);
    });

    it("refuses, at save time, a fallback that is the number itself, another of its numbers, or a blocked range", async () => {
      const [{ revision }] = await sql<[{ revision: number }]>`SELECT revision FROM phone_numbers WHERE id = ${phoneNumberId}`;
      for (const destination of ["+14155551000", forwardNumber, "+19005550100", "+19115550100"]) {
        const response = await inject({
          method: "PATCH", url: `/dashboard/v1/phone-numbers/${phoneNumberId}`,
          headers: { cookie, "if-match": `"${revision}"`, "content-type": "application/json" },
          payload: JSON.stringify({ fallbackDestination: destination }),
        });
        expect(response.statusCode, response.body).toBe(422);
        expect(JSON.parse(response.body).error.details).toHaveProperty("fallbackDestination");
      }
    });
  });

  describe("nothing secret reaches a response", () => {
    it("returns no token, signature or ciphertext on any path", async () => {
      const params = { CallSid: `CA_leak${Date.now()}`, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      const good = await post(params, sign(params));
      const bad = await post({ ...params, CallSid: `CA_leak2${Date.now()}` }, "forged");

      for (const body of [good.body, bad.body]) {
        expect(body).not.toContain(AUTH_TOKEN);
        expect(body).not.toContain(ACCOUNT_SID);
        expect(body).not.toContain("authToken");
        expect(body).not.toContain("ciphertext");
      }
    });
  });

  describe("the carrier settles whether it answered", () => {
    const statusPath = () => `/carrier/twilio/status/${phoneNumberId}`;

    const signFor = (path: string, params: Record<string, string>) =>
      createHmac("sha1", AUTH_TOKEN)
        .update(Buffer.from(twilioSignatureBase(`${BASE_URL}${path}`, params), "utf8"))
        .digest("base64");

    const postStatus = (params: Record<string, string>, signature?: string) => inject({
      method: "POST", url: statusPath(),
      headers: {
        "x-twilio-signature": signature ?? signFor(statusPath(), params),
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams(params).toString(),
    });

    /** A call taken all the way to `answer_requested` through the real voice webhook. */
    const answerRequested = async (): Promise<string> => {
      const providerCallId = `CA_cb${Math.random().toString(36).slice(2, 10)}`;
      const params = { CallSid: providerCallId, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      const response = await post(params, sign(params));
      expect(response.statusCode).toBe(200);
      const [call] = await sql<Array<{ status: string }>>`
        SELECT c.status FROM calls c
        JOIN inbound_call_admissions a ON a.call_id = c.id
        WHERE a.provider = 'twilio' AND a.provider_call_id = ${providerCallId}
      `;
      expect(call!.status).toBe("ringing");
      return providerCallId;
    };

    const stateOf = async (providerCallId: string) => {
      const [row] = await sql<Array<{ state: string; failure_code: string | null; answered_at: Date | null }>>`
        SELECT state, failure_code, answered_at FROM inbound_call_admissions
         WHERE provider = 'twilio' AND provider_call_id = ${providerCallId}
      `;
      return row!;
    };

    const callStateOf = async (providerCallId: string) => {
      const [row] = await sql<Array<{
        id: string; status: string; started_at: Date | null; ended_at: Date | null; ended_reason: string | null;
      }>>`
        SELECT c.id, c.status, c.started_at, c.ended_at, c.ended_reason
        FROM calls c JOIN inbound_call_admissions a ON a.call_id = c.id
        WHERE a.provider = 'twilio' AND a.provider_call_id = ${providerCallId}
      `;
      return row!;
    };

    it("refuses to settle a call on a forged callback", async () => {
      // The sharpest reason this endpoint needs the same signature standard as the voice
      // webhook: it is the only thing that can write `answered`. Unauthenticated, anyone could
      // forge a connected call and walk straight past the state machine.
      const providerCallId = await answerRequested();
      const response = await postStatus(
        { CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID },
        "forged-signature",
      );

      expect(response.statusCode).toBe(403);
      expect((await stateOf(providerCallId)).state).toBe("answer_requested");
    });

    it("settles to answered only on carrier evidence", async () => {
      const providerCallId = await answerRequested();
      expect((await stateOf(providerCallId)).state).toBe("answer_requested");

      const response = await postStatus({
        CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID, To: "+14155551000",
      });
      expect(response.statusCode).toBe(204);

      const settled = await stateOf(providerCallId);
      expect(settled.state).toBe("answered");
      expect(settled.answered_at).not.toBeNull();
      const call = await callStateOf(providerCallId);
      expect(call.status).toBe("in-progress");
      expect(call.started_at).not.toBeNull();
    });

    it("treats a completed call of zero seconds as never connected", async () => {
      // Twilio reports `completed` for calls that were never picked up. Reading that as
      // answered would record a connected call nobody was ever on -- a charge for silence on a
      // per-minute product.
      const providerCallId = await answerRequested();
      await postStatus({
        CallSid: providerCallId, CallStatus: "completed", CallDuration: "0",
        AccountSid: ACCOUNT_SID, To: "+14155551000",
      });

      const settled = await stateOf(providerCallId);
      expect(settled.state).toBe("answer_failed");
      expect(settled.failure_code).toBe("carrier_completed_without_connecting");
      expect(await callStateOf(providerCallId)).toMatchObject({
        status: "ended",
        ended_reason: "carrier_completed_without_connecting",
      });
    });

    it("settles to answer_failed when the carrier says it never connected", async () => {
      for (const [status, code] of [
        ["busy", "carrier_reported_busy"],
        ["no-answer", "carrier_reported_no_answer"],
        ["failed", "carrier_reported_failed"],
      ] as const) {
        const providerCallId = await answerRequested();
        await postStatus({ CallSid: providerCallId, CallStatus: status, AccountSid: ACCOUNT_SID, To: "+14155551000" });
        const settled = await stateOf(providerCallId);
        expect(settled.state, status).toBe("answer_failed");
        expect(settled.failure_code, status).toBe(code);
        expect(await callStateOf(providerCallId), status).toMatchObject({
          status: "ended",
          ended_reason: code,
        });
      }
    });

    it("ends an answered Call exactly once when the carrier reports completion", async () => {
      const providerCallId = await answerRequested();
      await postStatus({
        CallSid: providerCallId, CallStatus: "in-progress",
        AccountSid: ACCOUNT_SID, To: "+14155551000",
      });
      await postStatus({
        CallSid: providerCallId, CallStatus: "completed", CallDuration: "14",
        AccountSid: ACCOUNT_SID, To: "+14155551000",
      });
      // A carrier retry of the same terminal event is a no-op, not a second transition or job.
      await postStatus({
        CallSid: providerCallId, CallStatus: "completed", CallDuration: "14",
        AccountSid: ACCOUNT_SID, To: "+14155551000",
      });

      const call = await callStateOf(providerCallId);
      expect(call).toMatchObject({ status: "ended", ended_reason: "carrier_completed" });
      expect(call.ended_at).not.toBeNull();
      const [history] = await sql<Array<{ ended: string; analyses: string; active_leases: string }>>`
        SELECT
          (SELECT count(*)::text FROM call_state_transitions
            WHERE call_id = ${call.id} AND to_status = 'ended') AS ended,
          (SELECT count(*)::text FROM call_structured_output_analyses
            WHERE call_id = ${call.id}) AS analyses,
          (SELECT count(*)::text FROM inbound_call_capacity_leases
            WHERE call_id = ${call.id} AND released_at IS NULL) AS active_leases
      `;
      expect(history).toEqual({ ended: "1", analyses: "1", active_leases: "0" });
    });

    it("ignores a status that is not evidence either way", async () => {
      // `ringing` says nothing about whether the call connected. Settling on it would decide
      // the question on evidence that does not exist.
      const providerCallId = await answerRequested();
      const response = await postStatus({
        CallSid: providerCallId, CallStatus: "ringing", AccountSid: ACCOUNT_SID, To: "+14155551000",
      });
      expect(response.statusCode).toBe(204);
      expect((await stateOf(providerCallId)).state).toBe("answer_requested");
    });

    it("does not partially parse a malformed terminal duration", async () => {
      const providerCallId = await answerRequested();
      const response = await postStatus({
        CallSid: providerCallId,
        CallStatus: "completed",
        CallDuration: "14seconds",
        AccountSid: ACCOUNT_SID,
        To: "+14155551000",
      });
      expect(response.statusCode).toBe(204);
      expect((await stateOf(providerCallId)).state).toBe("answer_requested");
    });

    it("returns unavailable when authenticated reconciliation cannot commit", async () => {
      const providerCallId = await answerRequested();
      const controller = app.get(CarrierWebhookController) as unknown as {
        callbacks: InboundCallbackService;
      };
      const callbacks = controller.callbacks;
      const original = callbacks.reconcile;
      callbacks.reconcile = async () => { throw new Error("database unavailable"); };
      try {
        const response = await postStatus({
          CallSid: providerCallId,
          CallStatus: "in-progress",
          AccountSid: ACCOUNT_SID,
          To: "+14155551000",
        });
        expect(response.statusCode).toBe(503);
        expect(response.body).toBe("unavailable");
        expect((await stateOf(providerCallId)).state).toBe("answer_requested");
      } finally {
        callbacks.reconcile = original;
        // Release the fixture's capacity lease so this resilience test cannot poison later
        // admission cases in the same sequential suite.
        await original.call(callbacks, {
          provider: "twilio",
          providerCallId,
          settlement: { kind: "not_answered", code: "test_cleanup" },
          terminal: { connected: false, endedReason: "test_cleanup" },
        });
      }
    });

    it("is unmoved by duplicate and out-of-order callbacks", async () => {
      // Carriers deliver twice and out of order. A `completed` can arrive before the
      // `in-progress` that preceded it. Reconciliation only ever moves forward, so both are
      // no-ops rather than corrections that need a sequence number nobody can guarantee.
      const providerCallId = await answerRequested();
      await postStatus({ CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID, To: "+14155551000" });
      const first = await stateOf(providerCallId);
      expect(first.state).toBe("answered");

      // The same callback again.
      await postStatus({ CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID, To: "+14155551000" });
      // And a LATER-arriving earlier status, plus a failure status that would contradict it.
      await postStatus({ CallSid: providerCallId, CallStatus: "ringing", AccountSid: ACCOUNT_SID, To: "+14155551000" });
      await postStatus({ CallSid: providerCallId, CallStatus: "no-answer", AccountSid: ACCOUNT_SID, To: "+14155551000" });

      const after = await stateOf(providerCallId);
      expect(after.state).toBe("answered");
      // Not rewritten: the timestamp from the first settlement stands.
      expect(after.answered_at).toEqual(first.answered_at);
    });

    describe("the carrier event ledger", () => {
      // Every call a test answers is ended afterwards, so its capacity lease cannot starve the
      // admissions later tests in this sequential suite depend on.
      const opened: string[] = [];
      const answered = async () => {
        const providerCallId = await answerRequested();
        opened.push(providerCallId);
        return providerCallId;
      };
      afterEach(async () => {
        const callbacks = app.get(InboundCallbackService);
        for (const providerCallId of opened.splice(0)) {
          const connected = (await stateOf(providerCallId)).state !== "answer_requested";
          await callbacks.reconcile({
            provider: "twilio",
            providerCallId,
            settlement: connected ? { kind: "answered" } : { kind: "not_answered", code: "test_cleanup" },
            terminal: { connected, endedReason: "test_cleanup" },
          });
        }
      });

      const ledgerRows = async (providerCallId: string) => sql<Array<Record<string, any>>>`
        SELECT event_kind, identity_source, identity_key, provider_delivery_id, provider_sequence, provider_occurred_at,
               facts, delivery_count, processing_state, outcome, org_id, phone_number_id, retain_until, first_received_at
          FROM carrier_webhook_events WHERE provider = 'twilio' AND provider_call_id = ${providerCallId}
         ORDER BY first_received_at, provider_sequence NULLS FIRST`;

      it("records an authenticated callback once, redacted, and counts a redelivery without reapplying it", async () => {
        const providerCallId = await answered();
        const params = {
          CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID, SequenceNumber: "1",
          Timestamp: "Mon, 16 Aug 2010 03:45:01 +0000", To: "+14155551000", From: "+14155559999", CallerName: "Ada",
        };
        const first = await inject({
          method: "POST", url: statusPath(),
          headers: {
            "x-twilio-signature": signFor(statusPath(), params), "content-type": "application/x-www-form-urlencoded",
            "i-twilio-idempotency-token": "idem-1",
          },
          payload: new URLSearchParams(params).toString(),
        });
        expect(first.statusCode).toBe(204);
        const answeredAt = (await stateOf(providerCallId)).answered_at;

        const rows = await ledgerRows(providerCallId);
        const status = rows.filter((row) => row.event_kind === "voice_status");
        expect(status).toHaveLength(1);
        expect(status[0]).toMatchObject({
          identity_source: "canonical_digest", provider_delivery_id: "idem-1", provider_sequence: 1,
          provider_occurred_at: new Date("2010-08-16T03:45:01.000Z"), delivery_count: 1,
          processing_state: "processed", outcome: "settled_answered", org_id: orgId, phone_number_id: phoneNumberId,
          facts: { schemaVersion: 1, kind: "voice_status", status: "in-progress", durationSeconds: null, sipResponseCode: null, answeredBy: null },
        });
        // The ledger never holds who called whom, or their name.
        const serialized = JSON.stringify(rows);
        for (const pii of ["+1415555", "Ada"]) expect(serialized).not.toContain(pii);
        // Retention is set when the row is written: 30 days by default.
        const days = (status[0]!.retain_until.getTime() - status[0]!.first_received_at.getTime()) / 86_400_000;
        expect(days).toBeCloseTo(30, 3);

        // The carrier's retry: same signed content. Counted, not applied again.
        expect((await postStatus(params)).statusCode).toBe(204);
        const [again] = (await ledgerRows(providerCallId)).filter((row) => row.event_kind === "voice_status");
        expect(again).toMatchObject({ delivery_count: 2, outcome: "settled_answered", identity_key: status[0]!.identity_key });
        expect((await stateOf(providerCallId)).answered_at).toEqual(answeredAt);
      });

      it("records a callback the carrier numbered before one already applied as stale, and applies nothing", async () => {
        const providerCallId = await answered();
        const later = { CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID, SequenceNumber: "2" };
        expect((await postStatus(later)).statusCode).toBe(204);
        const earlier = { CallSid: providerCallId, CallStatus: "no-answer", AccountSid: ACCOUNT_SID, SequenceNumber: "1" };
        expect((await postStatus(earlier)).statusCode).toBe(204);

        const status = (await ledgerRows(providerCallId)).filter((row) => row.event_kind === "voice_status");
        expect(status.map((row) => [row.provider_sequence, row.outcome])).toEqual([[2, "settled_answered"], [1, "stale"]]);
        expect((await stateOf(providerCallId)).state).toBe("answered");
      });

      it("records the inbound call it answered, and counts the carrier's retries of it", async () => {
        const providerCallId = await answered();
        const [voice] = (await ledgerRows(providerCallId)).filter((row) => row.event_kind === "inbound_call");
        expect(voice).toMatchObject({
          delivery_count: 1, processing_state: "processed", outcome: "answer_requested",
          facts: { schemaVersion: 1, kind: "inbound_call" },
        });
        const params = { CallSid: providerCallId, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
        const retry = await post(params, sign(params));
        expect(retry.statusCode).toBe(200);
        const [counted] = (await ledgerRows(providerCallId)).filter((row) => row.event_kind === "inbound_call");
        expect(counted).toMatchObject({ delivery_count: 2, outcome: "answer_requested" });
      });

      it("writes nothing for a forged callback", async () => {
        const providerCallId = await answered();
        const before = await ledgerRows(providerCallId);
        const forged = await postStatus({ CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID }, "forged");
        expect(forged.statusCode).toBe(403);
        expect(await ledgerRows(providerCallId)).toEqual(before);
      });

      it("verifies the bytes that arrived: a repeated or undecodable parameter is refused before anything is written", async () => {
        const providerCallId = await answered();
        const params = { CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID };
        const before = await ledgerRows(providerCallId);
        for (const payload of [
          `${new URLSearchParams(params).toString()}&CallStatus=no-answer`,
          `${new URLSearchParams(params).toString()}&Bad=%E0%A4%A`,
        ]) {
          const response = await inject({
            method: "POST", url: statusPath(),
            headers: { "x-twilio-signature": signFor(statusPath(), params), "content-type": "application/x-www-form-urlencoded" },
            payload,
          });
          expect(response.statusCode).toBe(403);
        }
        expect(await ledgerRows(providerCallId)).toEqual(before);
        expect((await stateOf(providerCallId)).state).toBe("answer_requested");
      });

      it("leaves an event it could not apply unprocessed, so the carrier's retry applies it", async () => {
        const providerCallId = await answered();
        const controller = app.get(CarrierWebhookController) as unknown as { callbacks: InboundCallbackService };
        const original = controller.callbacks.reconcile;
        controller.callbacks.reconcile = async () => { throw new Error("database unavailable"); };
        const params = { CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID, SequenceNumber: "1" };
        try {
          expect((await postStatus(params)).statusCode).toBe(503);
        } finally {
          controller.callbacks.reconcile = original;
        }
        const [pending] = (await ledgerRows(providerCallId)).filter((row) => row.event_kind === "voice_status");
        expect(pending).toMatchObject({ processing_state: "received", outcome: null });

        expect((await postStatus(params)).statusCode).toBe(204);
        const [applied] = (await ledgerRows(providerCallId)).filter((row) => row.event_kind === "voice_status");
        expect(applied).toMatchObject({ processing_state: "processed", outcome: "settled_answered", delivery_count: 2 });
        expect((await stateOf(providerCallId)).state).toBe("answered");
      });

      it("keeps what was received immutable, a processed outcome final, and purges only what is past retention", async () => {
        const providerCallId = await answered();
        await postStatus({ CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID });
        await expect(sql`UPDATE carrier_webhook_events SET facts = '{"kind":"edited"}'::jsonb WHERE provider_call_id = ${providerCallId}`)
          .rejects.toMatchObject({ code: "23514" });
        await expect(sql`UPDATE carrier_webhook_events SET outcome = 'stale' WHERE provider_call_id = ${providerCallId} AND event_kind = 'voice_status'`)
          .rejects.toMatchObject({ code: "23514" });

        const expiredId = `cwe_expired_${Date.now()}`;
        await sql`
          INSERT INTO carrier_webhook_events (id, org_id, provider, event_kind, phone_number_id, provider_account_identifier,
            provider_call_id, identity_source, identity_key, facts, first_received_at, last_received_at, retain_until)
          VALUES (${expiredId}, ${orgId}, 'twilio', 'voice_status', ${phoneNumberId}, ${ACCOUNT_SID}, 'CA_old',
            'canonical_digest', ${"e".repeat(64)}, '{"schemaVersion":1}'::jsonb,
            clock_timestamp() - interval '40 days', clock_timestamp() - interval '40 days', clock_timestamp() - interval '10 days')`;
        const purged = await app.get(CarrierEventLedgerService).purgeExpired(1_000);
        expect(purged).toBeGreaterThanOrEqual(1);
        expect(await sql`SELECT id FROM carrier_webhook_events WHERE id = ${expiredId}`).toHaveLength(0);
        expect(await ledgerRows(providerCallId)).not.toHaveLength(0);
      });
    });

    describe("carrier call facts", () => {
      const opened: string[] = [];
      const answered = async () => {
        const providerCallId = await answerRequested();
        opened.push(providerCallId);
        return providerCallId;
      };
      afterEach(async () => {
        const callbacks = app.get(InboundCallbackService);
        for (const providerCallId of opened.splice(0)) {
          const connected = (await stateOf(providerCallId)).state !== "answer_requested";
          await callbacks.reconcile({
            provider: "twilio", providerCallId,
            settlement: connected ? { kind: "answered" } : { kind: "not_answered", code: "test_cleanup" },
            terminal: { connected, endedReason: "test_cleanup" },
          });
        }
        app.get(CarrierCallFactsService).factsFactory = carrierCallFactsFactory;
      });

      const factsOf = async (providerCallId: string) => (await sql<Array<Record<string, any>>>`
        SELECT f.* FROM call_carrier_facts f
          JOIN inbound_call_admissions a ON a.call_id = f.call_id
         WHERE a.provider = 'twilio' AND a.provider_call_id = ${providerCallId}`)[0];
      /** Make a pending row due now, as if its schedule had come round. */
      const due = (providerCallId: string) => sql`
        UPDATE call_carrier_facts SET next_fetch_at = clock_timestamp() - interval '1 second'
         WHERE provider_call_id = ${providerCallId} AND cost_state = 'pending'`;
      const carrier = (lookup: (sid: string) => Promise<CarrierCallLookup>) => {
        const asked: string[] = [];
        app.get(CarrierCallFactsService).factsFactory = () => () => ({
          lookup: async (sid: string) => { asked.push(sid); return lookup(sid); },
        });
        return asked;
      };
      const completed = (providerCallId: string, extra: Record<string, string> = {}) => postStatus({
        CallSid: providerCallId, CallStatus: "completed", CallDuration: "47", SipResponseCode: "200",
        AnsweredBy: "human", AccountSid: ACCOUNT_SID, SequenceNumber: "5", ...extra,
      });

      it("records what a callback carried: final status, duration, SIP code and answered-by, never a number", async () => {
        const providerCallId = await answered();
        await postStatus({ CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID, SequenceNumber: "1" });
        expect((await completed(providerCallId, { To: "+14155551000" })).statusCode).toBe(204);
        const facts = await factsOf(providerCallId);
        expect(facts).toMatchObject({
          provider: "twilio", direction: "inbound", provider_call_id: providerCallId, final_status: "completed",
          duration_seconds: 47, sip_response_code: 200, answered_by: "human", facts_source: "callback",
          cost_state: "pending", cost_micros: null, org_id: orgId,
        });
        expect(JSON.stringify(facts)).not.toContain("+1415");
      });

      it("reads the carrier's record once the call ended, and a priced cost is final", async () => {
        const providerCallId = await answered();
        await postStatus({ CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID, SequenceNumber: "1" });
        await completed(providerCallId);
        const asked = carrier(async () => ({
          kind: "found",
          record: { status: "completed", durationSeconds: 48, answeredBy: "human", price: { micros: 13_000, currency: "USD" } },
        }));
        await due(providerCallId);
        const swept = await app.get(CarrierCallFactsService).sweep(50);
        expect(swept.priced).toBeGreaterThanOrEqual(1);
        expect(asked).toContain(providerCallId);
        expect(await factsOf(providerCallId)).toMatchObject({
          // bigint arrives from the driver as a string: exact, never a float.
          cost_state: "priced", cost_micros: "13000", cost_currency: "USD", duration_seconds: 48,
          facts_source: "fetch", next_fetch_at: null, fetch_attempts: 1,
        });

        // The fetched record is authoritative: a late callback does not overwrite it.
        await completed(providerCallId, { CallDuration: "99", SequenceNumber: "6" });
        expect((await factsOf(providerCallId))!.duration_seconds).toBe(48);
        await expect(sql`UPDATE call_carrier_facts SET cost_micros = 1 WHERE provider_call_id = ${providerCallId}`)
          .rejects.toMatchObject({ code: "23514" });
      });

      it("keeps asking on a schedule while the carrier has not priced the call", async () => {
        const providerCallId = await answered();
        await postStatus({ CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID, SequenceNumber: "1" });
        await completed(providerCallId);
        carrier(async () => ({ kind: "found", record: { status: "completed", durationSeconds: 47, answeredBy: null, price: null } }));
        await due(providerCallId);
        await app.get(CarrierCallFactsService).sweep(50);
        const pending = await factsOf(providerCallId);
        expect(pending).toMatchObject({ cost_state: "pending", fetch_attempts: 1, facts_source: "fetch" });
        expect(pending!.next_fetch_at.getTime()).toBeGreaterThan(Date.now() + 60_000);

        // Not due yet: a second pass leaves it alone.
        const asked = carrier(async () => ({ kind: "not_found" }));
        await app.get(CarrierCallFactsService).sweep(50);
        expect(asked).not.toContain(providerCallId);
      });

      it("settles as unavailable, with a reason, when the carrier has no such call", async () => {
        const providerCallId = await answered();
        await postStatus({ CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID, SequenceNumber: "1" });
        await completed(providerCallId);
        carrier(async () => ({ kind: "not_found" }));
        await due(providerCallId);
        await app.get(CarrierCallFactsService).sweep(50);
        expect(await factsOf(providerCallId)).toMatchObject({
          cost_state: "unavailable", cost_unavailable_reason: "not_found", cost_micros: null, next_fetch_at: null,
        });
      });

      it("seeds an ended phone call no callback described, and never looks up a call still in progress", async () => {
        // One call at a time: the organization's capacity is shared by every call in this suite.
        const ended = await answered();
        await app.get(InboundCallbackService).reconcile({
          provider: "twilio", providerCallId: ended,
          settlement: { kind: "not_answered", code: "test" }, terminal: { connected: false, endedReason: "test" },
        });
        expect(await factsOf(ended)).toBeUndefined();
        const live = await answered();
        await postStatus({ CallSid: live, CallStatus: "in-progress", AccountSid: ACCOUNT_SID, SequenceNumber: "1" });
        // The live call's callback described it, but nothing about it is final yet.
        expect(await factsOf(live)).toMatchObject({ final_status: null, cost_state: "pending" });
        await due(live);
        const asked = carrier(async () => ({ kind: "not_found" }));
        await app.get(CarrierCallFactsService).sweep(50);
        expect(await factsOf(ended)).toMatchObject({ direction: "inbound", provider_call_id: ended, cost_state: "pending" });
        // Its first look waits for the carrier's record to settle...
        expect(asked).not.toContain(ended);
        // ...and a call still in progress is never looked up, however due its row is.
        expect(asked).not.toContain(live);
        expect(await factsOf(live)).toMatchObject({ cost_state: "pending", fetch_attempts: 0 });
      });
    });

    describe("a REFER from the media leg", () => {
      const referPath = () => `/carrier/twilio/refer/${phoneNumberId}`;
      const postRefer = (params: Record<string, string>, signature?: string) => inject({
        method: "POST", url: referPath(),
        headers: {
          "x-twilio-signature": signature ?? signFor(referPath(), params),
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: new URLSearchParams(params).toString(),
      });
      const referEvents = (callSid: string) => sql<Array<{ outcome: string | null; facts: unknown }>>`
        SELECT outcome, facts FROM carrier_webhook_events WHERE event_kind = 'call_refer' AND provider_call_id = ${callSid}`;

      it("offers the REFER route when it answers a call", async () => {
        const params = { CallSid: `CA_referurl${Date.now()}`, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
        const response = await post(params, sign(params));
        expect(response.statusCode).toBe(200);
        expect(response.body).toContain(`referUrl="${BASE_URL}/carrier/twilio/refer/${phoneNumberId}" referMethod="POST"`);
        await app.get(InboundCallbackService).reconcile({
          provider: "twilio", providerCallId: params.CallSid,
          settlement: { kind: "not_answered", code: "test_cleanup" }, terminal: { connected: false, endedReason: "test_cleanup" },
        });
      });

      it("declines a REFER Acalys did not ask for, with no instruction, and records that it did", async () => {
        const callSid = `CA_refer${Date.now()}`;
        const params = { CallSid: callSid, AccountSid: ACCOUNT_SID, ReferTransferTarget: "<sip:+19005550000@evil.example.com>" };
        const response = await postRefer(params);
        expect(response.statusCode).toBe(403);
        expect(response.body).not.toContain("<Dial>");
        expect(await referEvents(callSid)).toEqual([{ outcome: "transfer_declined", facts: { schemaVersion: 1, kind: "call_refer" } }]);
      });

      it("writes nothing for a forged REFER", async () => {
        const callSid = `CA_referforged${Date.now()}`;
        const response = await postRefer({ CallSid: callSid, AccountSid: ACCOUNT_SID, ReferTransferTarget: "tel:+14155550100" }, "forged");
        expect(response.statusCode).toBe(403);
        expect(await referEvents(callSid)).toEqual([]);
      });
    });

    it("never settles a call that was refused before it was ever answered", async () => {
      // A callback naming an admission that never reached `answer_requested` must not resurrect
      // it. `refused` is terminal, and the update is scoped so nothing else can be touched.
      const unrouted = `pn_cbunrouted${Date.now()}`;
      const sealed = encryption.encrypt(
        JSON.stringify({ accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN }),
        phoneNumberSecretAad(orgId, unrouted),
      );
      await sql`
        INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status,
                                   provider_secret_ciphertext, provider_secret_iv,
                                   provider_secret_tag, provider_secret_key_version)
        VALUES (${unrouted}, ${orgId}, 'twilio', '+14155551002', 'Unrouted cb', 'requires_setup',
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
      `;
      const voicePath = `/carrier/twilio/voice/${unrouted}`;
      const providerCallId = `CA_cbref${Date.now()}`;
      const voiceParams = { CallSid: providerCallId, To: "+14155551002", From: "+14155559999", AccountSid: ACCOUNT_SID };
      await inject({
        method: "POST", url: voicePath,
        headers: { "x-twilio-signature": signFor(voicePath, voiceParams), "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams(voiceParams).toString(),
      });
      expect((await stateOf(providerCallId)).state).toBe("refused");

      await postStatus({ CallSid: providerCallId, CallStatus: "in-progress", AccountSid: ACCOUNT_SID, To: "+14155551000" });
      expect((await stateOf(providerCallId)).state).toBe("refused");
    });

    it("settles a call the carrier never came back about", async () => {
      // The crash case. If the process died between committing `answer_requested` and the
      // response leaving, the carrier may never have been asked -- and no callback is coming.
      // Left alone the row is indistinguishable from a call still connecting.
      const providerCallId = await answerRequested();
      await sql`
        UPDATE inbound_call_admissions
           SET answer_requested_at = now() - interval '10 minutes'
         WHERE provider = 'twilio' AND provider_call_id = ${providerCallId}
      `;

      const swept = await app.get(InboundCallbackService)
        .expireUnsettled(new Date(Date.now() - 60_000));
      expect(swept).toBeGreaterThan(0);

      const settled = await stateOf(providerCallId);
      // Settled as NOT answered. Assuming a call connected because we asked for it would record
      // connected calls that never happened -- and charge for them.
      expect(settled.state).toBe("answer_failed");
      expect(settled.failure_code).toBe("answer_never_confirmed");
      expect(await callStateOf(providerCallId)).toMatchObject({
        status: "ended",
        ended_reason: "answer_never_confirmed",
      });
    });

    it("leaves a recent answer_requested alone", async () => {
      // The sweep must not settle a call that is simply still connecting. A caller who picks up
      // three seconds in would otherwise find the call already recorded as failed.
      const providerCallId = await answerRequested();
      const swept = await app.get(InboundCallbackService)
        .expireUnsettled(new Date(Date.now() - 60_000));
      expect(swept).toBe(0);
      expect((await stateOf(providerCallId)).state).toBe("answer_requested");
    });
  });

  describe("a deployment that cannot carry a call does not answer one", () => {
    // Typed as the interface on purpose: the assertions below call it the way the controller
    // does, so they prove the refusal is reachable through the contract rather than through
    // this class's own narrower signatures.
    const disabled: InboundTelephonyTransport = new UnavailableInboundTelephonyTransport();

    it("returns 503 for a perfectly valid call, and writes nothing", async () => {
      // The hazard this boundary removes: a real Twilio number pointed at this endpoint while
      // no media path exists would have answered, connected a caller to silence, and billed
      // them for it. Documentation calling the answer a placeholder is not a control.
      const providerCallId = `CA_off${Date.now()}`;
      const params = { CallSid: providerCallId, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };

      const [beforeAdmissions] = await admissionRows();
      const [beforeCalls] = await callRows();
      const response = await withTransport(disabled, () => post(params, sign(params)));
      const [afterAdmissions] = await admissionRows();
      const [afterCalls] = await callRows();

      expect(response.statusCode).toBe(503);
      // No admission, no Call. There is no valid admission decision to take when Acalys cannot
      // serve the call, so none is recorded.
      expect(afterAdmissions!.n).toBe(beforeAdmissions!.n);
      expect(afterCalls!.n).toBe(beforeCalls!.n);

      const [row] = await sql<Array<{ state: string }>>`
        SELECT state FROM inbound_call_admissions
         WHERE provider = 'twilio' AND provider_call_id = ${providerCallId}
      `;
      expect(row).toBeUndefined();
    });

    it("returns no call-control instruction at all", async () => {
      // Not a refusal either. `<Reject>` would tell the caller's carrier this number declined
      // them, when the truth is that Acalys is unavailable -- a different fact with a different
      // remedy, and one that must not be recorded against the customer's configuration.
      const params = { CallSid: `CA_off2${Date.now()}`, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      const response = await withTransport(disabled, () => post(params, sign(params)));

      expect(response.body).not.toContain("<Response>");
      expect(response.body).not.toContain("<Reject");
      expect(response.body).not.toMatch(/<Dial|<Say|<Play|<Pause/);
    });

    it("never writes answer_requested", async () => {
      const providerCallId = `CA_off3${Date.now()}`;
      const params = { CallSid: providerCallId, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      await withTransport(disabled, () => post(params, sign(params)));

      const [any] = await sql<Array<{ n: string }>>`
        SELECT count(*)::text AS n FROM inbound_call_admissions
         WHERE state = 'answer_requested' AND provider_call_id = ${providerCallId}
      `;
      expect(any!.n).toBe("0");
    });

    it("still fails an unauthenticated request at the security boundary first", async () => {
      // Readiness is checked AFTER the signature. Otherwise this endpoint would answer 503 to
      // anyone, turning it into a probe for what a deployment can do.
      const params = { CallSid: `CA_off4${Date.now()}`, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      const response = await withTransport(disabled, () => post(params, "forged-signature"));
      expect(response.statusCode).toBe(403);
    });

    it("cannot be made to produce an answering document", async () => {
      // The type permits asking; the implementation refuses. That is what makes the readiness
      // check load-bearing rather than a convention a later caller can skip.
      expect(disabled.isInstalled()).toBe(false);
      expect(await disabled.bindingForNewCall({ phoneNumberId })).toBeNull();
      // It cannot freeze a room either, so nothing downstream can be handed a target to
      // render -- the refusal is not one check that a later caller could route around.
      expect(await disabled.freezeTx(null as never, {
        orgId, callId: "call_never", assistantVersionId: "asstv_never", sipBindingId,
      })).toBeNull();
      expect(() => disabled.buildAnswer(null as never)).toThrow(/cannot be answered/i);
    });
  });

  describe("a carrier credential rotation", () => {
    const ROTATED_TOKEN = "abcdefabcdefabcdefabcdefabcdef01";
    const snapshotFor = (providerCallId: string) => sql<Array<{ id: string; secret_version: number | null }>>`
      SELECT c.id, c.telephony_provider_secret_version AS secret_version
        FROM calls c
        JOIN inbound_call_admissions a ON a.call_id = c.id
       WHERE a.provider = 'twilio' AND a.provider_call_id = ${providerCallId}
    `;

    it("keeps admitted Calls on the generation that authenticated them and freezes new ones at the next", async () => {
      // Earlier cases in this sequential suite hold capacity; this case is about credentials.
      await sql`UPDATE organization_concurrency_limits SET concurrency_limit = 50, updated_at = now() WHERE org_id = ${orgId}`;
      const before = { CallSid: `CA_rot_before${Date.now()}`, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      expect((await post(before, sign(before))).statusCode).toBe(200);
      const [admitted] = await snapshotFor(before.CallSid);
      expect(admitted!.secret_version).toBe(1);

      const sealed = encryption.encrypt(
        JSON.stringify({ accountSid: ACCOUNT_SID, authToken: ROTATED_TOKEN }),
        telephonyProviderAccountSecretAad(orgId, telephonyProviderAccountId),
      );
      await sql`
        UPDATE telephony_provider_accounts
           SET secret_ciphertext = ${sealed.ciphertext}, secret_iv = ${sealed.iv}, secret_tag = ${sealed.tag},
               encryption_key_version = ${sealed.keyVersion}, secret_version = secret_version + 1,
               secret_rotated_at = clock_timestamp()
         WHERE id = ${telephonyProviderAccountId}
      `;

      // Admission-time evidence is not re-judged: a later write to the admitted Call succeeds
      // and its snapshot still names the generation that actually authenticated it.
      await sql`UPDATE calls SET updated_at = clock_timestamp() WHERE id = ${admitted!.id}`;
      const replay = { ...before, RetryCount: "1" };
      expect((await post(replay, sign(replay, undefined, ROTATED_TOKEN))).statusCode).toBe(200);
      expect((await snapshotFor(before.CallSid))[0]!.secret_version).toBe(1);

      // The superseded token proves nothing any more, and writes nothing.
      const stale = { CallSid: `CA_rot_stale${Date.now()}`, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      expect((await post(stale, sign(stale))).statusCode).toBe(403);
      expect(await snapshotFor(stale.CallSid)).toHaveLength(0);

      const after = { CallSid: `CA_rot_after${Date.now()}`, To: "+14155551000", From: "+14155559999", AccountSid: ACCOUNT_SID };
      expect((await post(after, sign(after, undefined, ROTATED_TOKEN))).statusCode).toBe(200);
      expect((await snapshotFor(after.CallSid))[0]!.secret_version).toBe(2);
    });
  });
});
