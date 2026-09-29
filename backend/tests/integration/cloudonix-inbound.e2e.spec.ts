import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";
import { FakeCloudonix } from "../helpers/fake-cloudonix.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { env } from "../../src/config/env.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { CarrierApplicationService } from "../../src/modules/telephony/carrier-application/carrier-application.service.js";
import { CarrierNumberProvisioningService } from "../../src/modules/telephony/carrier-number-provisioning.service.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
import {
  INBOUND_TELEPHONY_TRANSPORT,
  type InboundAnswerPlan,
} from "../../src/modules/calls/inbound/inbound-telephony-transport.js";

const DOMAIN = "acme.cloudonix.net";
const API_KEY = "cloudonix-api-key-fixture";

describe.sequential("Cloudonix inbound calls", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let orgId: string;
  let applicationId: string;
  let answerUrl: string;
  let previousBase: string | undefined;
  let installed = true;
  const realFetch = globalThis.fetch;
  const cloudonix = new FakeCloudonix(DOMAIN, API_KEY, realFetch);
  const accountId = "telacct_cloudonix_inbound";
  const sipBindingId = "lksip_cloudonix_fixture";
  const routed = "+918012345678";
  const unrouted = "+918012345679";
  const caller = "+919812345678";

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const base = () => env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/$/, "");

  /** Cloudonix's record of a live inbound call executing Acalys' application. */
  function liveSession(token: string, to = routed): void {
    cloudonix.sessions.set(token, {
      token, domain: DOMAIN, url: answerUrl, direction: "Inbound",
      destination: to.slice(1), callerId: caller.slice(1), endTime: null,
    });
  }

  /** A request exactly as Cloudonix sends it: JSON, with its X-CX headers and no signature. */
  function post(route: "answer" | "dial", body: Record<string, unknown>) {
    return inject({
      method: "POST",
      url: `/carrier/cloudonix/events/${applicationId}/${route}`,
      headers: {
        "content-type": "application/json",
        "x-cx-session": String(body.Session ?? ""),
        "x-cx-domain": DOMAIN,
        "x-cx-apikey": "whatever-cloudonix-sends",
      },
      payload: JSON.stringify(body),
    });
  }
  const call = (token: string, to = routed) => ({
    CallSid: token, Session: token, Domain: DOMAIN, Direction: "inbound", To: to.slice(1), From: caller.slice(1),
    SessionData: { profile: { ignored: true } },
  });
  const admission = async (token: string) =>
    (await sql<Array<Record<string, any>>>`SELECT * FROM inbound_call_admissions WHERE provider = 'cloudonix' AND provider_call_id = ${token}`)[0];

  beforeAll(async () => {
    previousBase = process.env.TELEPHONY_PUBLIC_BASE_URL;
    process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase || "https://carrier.acalys.test";
    vi.stubGlobal("fetch", cloudonix.fetch);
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
        'platform.sip.livekit.cloud', 'acalys-cloudonix-fixture', 'c', 'i', 't', 1,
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

    const owner = await signup(app, "cloudonix-inbound@example.test", "Cloudonix Inbound");
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: owner.cookie }, payload: { name: "Cloudonix Answerer" },
    });
    const assistantId = json<any>(created).id;
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie: owner.cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    orgId = owner.body.organization.id;
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify({ domain: DOMAIN, apiKey: API_KEY }), telephonyProviderAccountSecretAad(orgId, accountId));
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'cloudonix', 'Cloudonix', 'cloudonix', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, inbound_assistant_id, telephony_provider_account_id)
      VALUES ('pn_cx_routed', ${orgId}, 'cloudonix', ${routed}, 'Cloudonix line', 'requires_setup', ${assistantId}, ${accountId}),
             ('pn_cx_unrouted', ${orgId}, 'cloudonix', ${unrouted}, 'Unrouted', 'requires_setup', NULL, ${accountId})
    `;
  });

  beforeEach(() => {
    installed = true;
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    if (previousBase === undefined) delete process.env.TELEPHONY_PUBLIC_BASE_URL;
    else process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase;
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("creates the CXML voice application on the domain and binds each number's DNID to it", async () => {
    const numbers = app.get(CarrierNumberProvisioningService);
    expect(await numbers.provision(orgId, "pn_cx_routed")).toMatchObject({ kind: "pending", code: "carrier_application_pending" });
    const [row] = await sql<Array<Record<string, any>>>`SELECT * FROM telephony_carrier_applications WHERE telephony_provider_account_id = ${accountId}`;
    applicationId = row!.id;
    answerUrl = `${base()}/carrier/cloudonix/events/${applicationId}/answer`;
    expect(await app.get(CarrierApplicationService).apply(applicationId)).toMatchObject({ kind: "ready" });
    const remote = [...cloudonix.applications.values()][0]!;
    expect(remote).toMatchObject({ type: "cxml", method: "POST", url: answerUrl });

    expect(await numbers.provision(orgId, "pn_cx_routed")).toMatchObject({ kind: "ready" });
    expect(await numbers.provision(orgId, "pn_cx_unrouted")).toMatchObject({ kind: "ready" });
    expect([...cloudonix.dnids.values()].map((entry) => [entry.source, entry.applicationId]).sort())
      .toEqual([[routed, remote.id], [unrouted, remote.id]].sort());
  });

  it("answers a call Cloudonix confirms with CXML dialling the frozen room with the digest credential", async () => {
    liveSession("tok-1");
    const response = await post("answer", call("tok-1"));
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["content-type"]).toContain("application/xml");
    expect(response.body).toMatch(/<Dial action="[^"]+\/carrier\/cloudonix\/events\/[^"]+\/dial" method="POST" timeout="30">/);
    expect(response.body).toMatch(/<Sip username="acalys-test" password="test-sip-password">sip:room-call_[^@]+@sip\.acalys\.test;transport=tcp<\/Sip>/);
    expect(await admission("tok-1")).toMatchObject({ state: "answer_requested", phone_number_id: "pn_cx_routed" });

    // Cloudonix asking again reaches the same decision and the same room.
    const again = await post("answer", call("tok-1"));
    expect(again.body).toBe(response.body);
    expect(await sql`SELECT count(*)::int AS n FROM inbound_call_admissions WHERE provider_call_id = 'tok-1'`).toEqual([{ n: 1 }]);
  });

  it("refuses a request Cloudonix does not confirm, writing nothing and releasing no room", async () => {
    const forged = await post("answer", call("tok-forged"));
    expect(forged.statusCode).toBe(403);
    expect(forged.body).not.toContain("sip:");
    liveSession("tok-elsewhere");
    cloudonix.sessions.get("tok-elsewhere")!.url = "https://someone-else.example/app";
    expect((await post("answer", call("tok-elsewhere"))).statusCode).toBe(403);
    expect(await admission("tok-forged")).toBeUndefined();
    expect(await admission("tok-elsewhere")).toBeUndefined();
  });

  it("rejects an unrouted number unanswered, and answers congestion when Cloudonix cannot be asked", async () => {
    liveSession("tok-unrouted", unrouted);
    const refused = await post("answer", call("tok-unrouted", unrouted));
    expect(refused.body).toContain('<Reject reason="rejected"/>');
    expect(await admission("tok-unrouted")).toMatchObject({ state: "refused", refusal_code: "number_not_routed" });

    liveSession("tok-down");
    cloudonix.failures.set(`GET /customers/self/domains/${DOMAIN}/sessions`, 503);
    const down = await post("answer", call("tok-down"));
    expect(down.statusCode).toBe(200);
    expect(down.body).toContain('<Reject reason="congestion"/>');
    expect(await admission("tok-down")).toBeUndefined();
  });

  it("settles the leg into LiveKit from the dial action: connected-and-ended, or never connected", async () => {
    const completed = await post("dial", { Session: "tok-1", Domain: DOMAIN, DialCallStatus: "completed", DialCallDuration: 61 });
    expect(completed.statusCode, completed.body).toBe(200);
    expect(completed.body).toContain("<Hangup/>");
    expect(await admission("tok-1")).toMatchObject({ state: "answered" });
    const [call1] = await sql<Array<Record<string, any>>>`SELECT status FROM calls WHERE id = ${(await admission("tok-1"))!.call_id}`;
    expect(call1!.status).toBe("ended");

    liveSession("tok-2");
    await post("answer", call("tok-2"));
    const missed = await post("dial", { Session: "tok-2", Domain: DOMAIN, DialCallStatus: "no-answer", DialCallDuration: 30 });
    expect(missed.statusCode).toBe(200);
    expect(await admission("tok-2")).toMatchObject({ state: "answer_failed", failure_code: "carrier_reported_no_answer" });

    // A dial action for a session Cloudonix does not know is not believed.
    expect((await post("dial", { Session: "tok-nope", Domain: DOMAIN, DialCallStatus: "completed" })).statusCode).toBe(403);
  });
});
