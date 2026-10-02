import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
import { TelnyxCallControlService } from "../../src/modules/telephony/telnyx-call-control.service.js";
import { CarrierCallFactsService } from "../../src/modules/telephony/carrier-call-facts.service.js";
import {
  telnyxLegState,
  type TelnyxTransferTarget,
} from "../../src/modules/telephony/providers/telnyx/telnyx-call-commands.adapter.js";
import {
  INBOUND_TELEPHONY_TRANSPORT,
  type InboundTelephonyTransport,
} from "../../src/modules/calls/inbound/inbound-telephony-transport.js";

const BASE_URL = "https://carrier.acalys.test";
const REMOTE_APP = "1684641123236054244";

/** What Acalys told Telnyx, in order. */
type Command =
  | { action: "transfer"; callControlId: string; plan: TelnyxTransferTarget; commandId: string }
  | { action: "reject"; callControlId: string; reason: string; commandId: string }
  | { action: "hangup"; callControlId: string; commandId: string }
  | { action: "forward"; callControlId: string; target: { to: string; timeout_secs: number; time_limit_secs: number }; commandId: string };

describe.sequential("Telnyx inbound calls", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let orgId: string;
  let previousBase: string | undefined;
  let privateKey: KeyObject;
  const stranger = generateKeyPairSync("ed25519").privateKey;
  const applicationId = "tcapp_inbound_fixture";
  const accountId = "telacct_telnyx_inbound";
  const routedNumber = "+14155552000";
  const unroutedNumber = "+14155552001";
  let installed = true;
  const commands: Command[] = [];
  let forwardOutcome: "sent" | "unavailable" = "sent";
  let eventSeq = 0;

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);

  function event(eventType: string, payload: Record<string, unknown>, id = `evt-${++eventSeq}`) {
    return {
      data: {
        record_type: "event", id, event_type: eventType, occurred_at: new Date().toISOString(),
        payload: {
          call_control_id: "v3:call-1", connection_id: REMOTE_APP, call_leg_id: "leg-1", call_session_id: "s-1",
          from: "+14155559999", to: routedNumber, direction: "incoming", state: "parked", ...payload,
        },
      },
    };
  }

  /** A delivery exactly as Telnyx makes it: `timestamp|body`, Ed25519, base64. */
  function deliver(body: unknown, options: { key?: KeyObject; application?: string; raw?: string } = {}) {
    const raw = options.raw ?? JSON.stringify(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = sign(null, Buffer.from(`${timestamp}|${raw}`), options.key ?? privateKey).toString("base64");
    return inject({
      method: "POST",
      url: `/carrier/telnyx/events/${options.application ?? applicationId}`,
      headers: { "content-type": "application/json", "telnyx-signature-ed25519": signature, "telnyx-timestamp": timestamp },
      payload: raw,
    });
  }

  const admissions = () => sql<Array<Record<string, any>>>`SELECT * FROM inbound_call_admissions ORDER BY received_at`;

  beforeAll(async () => {
    previousBase = process.env.TELEPHONY_PUBLIC_BASE_URL;
    process.env.TELEPHONY_PUBLIC_BASE_URL = BASE_URL;
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });

    const sipBindingId = "lksip_telnyx_fixture";
    await sql`
      INSERT INTO livekit_sip_bindings (
        id, org_id, project_source, project_credential_id, project_server_url,
        sip_endpoint_host, sip_username, sip_password_ciphertext, sip_password_iv,
        sip_password_tag, sip_password_key_version, desired_revision,
        remote_inbound_trunk_id, remote_dispatch_rule_id, observed_revision,
        secret_generation, remote_secret_generation, status
      ) VALUES (
        ${sipBindingId}, NULL, 'platform', NULL, 'wss://platform.livekit.cloud',
        'platform.sip.livekit.cloud', 'acalys-telnyx-fixture', 'c', 'i', 't', 1,
        'fixture-revision', 'ST_fixture', 'SDR_fixture', 'fixture-revision', 1, 1, 'ready'
      )
    `;
    const transport: InboundTelephonyTransport = {
      kind: "test-ready",
      isInstalled: () => installed,
      bindingForNewCall: async () => ({ bindingId: sipBindingId }),
      lockForAdmissionTx: (tx, bindingId) => app.get(LiveKitSipBindingService).lockForAdmissionTx(tx, bindingId),
      freezeTx: async (_tx, { callId }) => ({
        kind: "sip", roomName: `room-${callId}`, endpointHost: "sip.acalys.test",
        username: "acalys-test", password: "test-sip-password", bindingId: sipBindingId,
      }),
      buildAnswer: () => { throw new Error("Telnyx builds its plan in the call-control service"); },
    };
    const container = app.get<Record<string, unknown>>(INBOUND_TELEPHONY_TRANSPORT);
    container.isInstalled = () => transport.isInstalled();
    container.bindingForNewCall = (input: any) => transport.bindingForNewCall(input);
    container.lockForAdmissionTx = (tx: any, id: string) => transport.lockForAdmissionTx(tx, id);
    container.freezeTx = (tx: any, input: any) => transport.freezeTx(tx, input);

    const owner = await signup(app, "telnyx-inbound@example.test", "Telnyx Inbound");
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: owner.cookie }, payload: { name: "Telnyx Answerer" },
    });
    const assistantId = json<any>(created).id;
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie: owner.cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    orgId = owner.body.organization.id;

    const pair = generateKeyPairSync("ed25519");
    privateKey = pair.privateKey;
    const der = pair.publicKey.export({ format: "der", type: "spki" });
    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ apiKey: `KEY${"d".repeat(40)}`, publicKey: der.subarray(der.length - 32).toString("base64") }),
      telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name,
        secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'telnyx', 'Telnyx', 'telnyx',
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    await sql`
      INSERT INTO telephony_carrier_applications (
        id, org_id, provider_key, telephony_provider_account_id, desired_revision, observed_revision,
        status, remote_application_id
      ) VALUES (${applicationId}, ${orgId}, 'telnyx', ${accountId}, 'r1', 'r1', 'ready', ${REMOTE_APP})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status,
                                 inbound_assistant_id, telephony_provider_account_id)
      VALUES ('pn_telnyx_routed', ${orgId}, 'telnyx', ${routedNumber}, 'Telnyx line', 'requires_setup',
              ${assistantId}, ${accountId}),
             ('pn_telnyx_unrouted', ${orgId}, 'telnyx', ${unroutedNumber}, 'Unrouted', 'requires_setup',
              NULL, ${accountId})
    `;

    const control = app.get(TelnyxCallControlService);
    control.commands = () => ({
      transfer: async (callControlId, plan, commandId) => {
        commands.push({ action: "transfer", callControlId, plan, commandId });
        return { kind: "sent" };
      },
      reject: async (callControlId, reason, commandId) => {
        commands.push({ action: "reject", callControlId, reason, commandId });
        return { kind: "sent" };
      },
      hangup: async (callControlId, commandId) => {
        commands.push({ action: "hangup", callControlId, commandId });
        return { kind: "sent" };
      },
      forward: async (callControlId, target, commandId) => {
        commands.push({ action: "forward", callControlId, target, commandId });
        return { kind: forwardOutcome };
      },
    });
  });

  beforeEach(() => {
    commands.length = 0;
    installed = true;
    forwardOutcome = "sent";
  });

  afterAll(async () => {
    if (previousBase === undefined) delete process.env.TELEPHONY_PUBLIC_BASE_URL;
    else process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase;
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("admits a signed incoming call, commits answer_requested, then connects it to the frozen room", async () => {
    const body = event("call.initiated", {});
    const response = await deliver(body);
    expect(response.statusCode, response.body).toBe(200);
    const [admission] = await admissions();
    expect(admission).toMatchObject({ provider: "telnyx", provider_call_id: "v3:call-1", state: "answer_requested" });
    expect(commands).toEqual([{
      action: "transfer",
      callControlId: "v3:call-1",
      commandId: `acalys-answer-${admission!.id}`,
      plan: {
        kind: "sip",
        uri: `sip:room-${admission!.call_id}@sip.acalys.test;transport=tcp`,
        username: "acalys-test",
        password: "test-sip-password",
        headers: {},
      },
    }]);
    const [ledger] = await sql`SELECT identity_source, identity_key, outcome FROM carrier_webhook_events WHERE provider = 'telnyx'`;
    expect(ledger).toMatchObject({ identity_source: "provider_event_id", identity_key: body.data.id, outcome: "answer_requested" });

    // Telnyx redelivers the same event: the same admission, the same command id -- heard once.
    commands.length = 0;
    const redelivered = await deliver(body);
    expect(redelivered.statusCode).toBe(200);
    expect(await admissions()).toHaveLength(1);
    expect(commands).toHaveLength(1);
    expect(commands[0]!.commandId).toBe(`acalys-answer-${admission!.id}`);
    expect((await sql`SELECT delivery_count FROM carrier_webhook_events WHERE provider = 'telnyx'`)[0]!.delivery_count).toBe(2);
  });

  it("settles the call from signed bridged and hangup events", async () => {
    expect((await deliver(event("call.bridged", {}))).statusCode).toBe(200);
    const [answered] = await admissions();
    expect(answered).toMatchObject({ state: "answered" });
    const [inProgress] = await sql`SELECT status FROM calls WHERE id = ${answered!.call_id}`;
    expect(inProgress).toMatchObject({ status: "in-progress" });

    expect((await deliver(event("call.hangup", { hangup_cause: "normal_clearing", sip_hangup_cause: "200" }))).statusCode).toBe(200);
    const [ended] = await sql`SELECT status, ended_reason FROM calls WHERE id = ${answered!.call_id}`;
    expect(ended).toMatchObject({ status: "ended", ended_reason: "carrier_completed" });
    expect(commands).toEqual([]);
  });

  it("refuses what it must refuse -- with the matching cause, and before anyone is billed", async () => {
    // A number with no Assistant routed: a configuration refusal the caller hears as declined.
    await deliver(event("call.initiated", { call_control_id: "v3:call-unrouted", to: unroutedNumber }));
    // A number that is no registration of this account's.
    await deliver(event("call.initiated", { call_control_id: "v3:call-unknown", to: "+14155552099" }));
    // No media transport: Acalys cannot carry it now, and Telnyx will not retry, so say so.
    installed = false;
    await deliver(event("call.initiated", { call_control_id: "v3:call-down", to: routedNumber }));
    expect(commands.map((command) => [command.action, command.callControlId, command.action === "reject" ? command.reason : ""]))
      .toEqual([
        ["reject", "v3:call-unrouted", "reject"],
        ["reject", "v3:call-unknown", "not_found"],
        ["reject", "v3:call-down", "temporary_failure"],
      ]);
    expect(commands.every((command) => command.commandId.startsWith("acalys-refuse-"))).toBe(true);
    const states = (await admissions()).map((row) => [row.provider_call_id, row.state]);
    expect(states).not.toContainEqual(["v3:call-unknown", expect.anything()]);
  });

  it("forwards a refused call to the number's fallback, and refuses it if Telnyx does not take the forward", async () => {
    await sql`UPDATE phone_numbers SET fallback_destination = '+14155557788', revision = revision + 1
               WHERE id = 'pn_telnyx_unrouted'`;
    await sql`
      INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, calls_per_minute,
                                                          daily_minutes_cap, updated_by)
      VALUES (${orgId}, true, ARRAY['1'], 100, 1000, 'test')
    `;
    try {
      await deliver(event("call.initiated", { call_control_id: "v3:call-forward", to: unroutedNumber }));
      expect(commands).toEqual([{
        action: "forward", callControlId: "v3:call-forward",
        target: { to: "+14155557788", timeout_secs: 30, time_limit_secs: 1800 },
        commandId: expect.stringMatching(/^acalys-forward-[0-9a-f]{32}$/),
      }]);

      commands.length = 0;
      forwardOutcome = "unavailable";
      await deliver(event("call.initiated", { call_control_id: "v3:call-forward-down", to: unroutedNumber }));
      // Never left ringing: the forward Telnyx would not take becomes the refusal it replaced.
      expect(commands.map((command) => command.action)).toEqual(["forward", "reject"]);
    } finally {
      await sql`DELETE FROM organization_outbound_calling_policies WHERE org_id = ${orgId}`;
      await sql`UPDATE phone_numbers SET fallback_destination = '', revision = revision + 1
                 WHERE id = 'pn_telnyx_unrouted'`;
    }
  });

  it("rejects forgeries and events for another application, leaving nothing behind", async () => {
    const before = (await admissions()).length;
    const ledgerBefore = (await sql`SELECT count(*)::int AS n FROM carrier_webhook_events`)[0]!.n;
    const forged = await deliver(event("call.initiated", { call_control_id: "v3:forged" }), { key: stranger });
    expect(forged.statusCode).toBe(403);
    const otherApp = await deliver(event("call.initiated", { call_control_id: "v3:other", connection_id: "999" }));
    expect(otherApp.statusCode).toBe(403);
    const unknownRoute = await deliver(event("call.initiated", { call_control_id: "v3:route" }), { application: "tcapp_nobody" });
    expect(unknownRoute.statusCode).toBe(403);
    // The same response for every refusal: the route is no oracle for what exists.
    expect(new Set([forged.body, otherApp.body, unknownRoute.body]).size).toBe(1);
    expect((await admissions()).length).toBe(before);
    expect((await sql`SELECT count(*)::int AS n FROM carrier_webhook_events`)[0]!.n).toBe(ledgerBefore);
    expect(commands).toEqual([]);
  });

  it("acknowledges genuine events about legs Acalys placed without acting on them", async () => {
    const response = await deliver(event("call.initiated", { call_control_id: "v3:leg-b", direction: "outgoing" }));
    expect(response.statusCode).toBe(200);
    expect(commands).toEqual([]);
    expect((await admissions()).some((row) => row.provider_call_id === "v3:leg-b")).toBe(false);
  });

  it("hangs the caller up when the leg into LiveKit fails, instead of leaving them in silence", async () => {
    await deliver(event("call.initiated", { call_control_id: "v3:call-failed" }));
    const failing = (await admissions()).find((row) => row.provider_call_id === "v3:call-failed")!;
    commands.length = 0;
    const transfer = { client_state: telnyxLegState("v3:call-failed"), direction: "outgoing" };
    // The placed leg ending normally is not the caller's end...
    expect((await deliver(event("call.hangup", { call_control_id: "v3:leg-b-ok", ...transfer, hangup_cause: "normal_clearing" }))).statusCode).toBe(200);
    expect((await admissions()).find((row) => row.id === failing.id)!.state).toBe("answer_requested");
    // ...but it failing before it connected means the caller's call never will.
    expect((await deliver(event("call.hangup", { call_control_id: "v3:leg-b", ...transfer, hangup_cause: "call_rejected", sip_hangup_cause: "603" }))).statusCode).toBe(200);
    expect((await admissions()).find((row) => row.id === failing.id)).toMatchObject({ state: "answer_failed" });
    expect(commands).toEqual([expect.objectContaining({ action: "hangup", callControlId: "v3:call-failed" })]);
  });

  it("re-sends the connect command for a call still waiting on one, and stops once the window closes", async () => {
    await deliver(event("call.initiated", { call_control_id: "v3:call-lost" }));
    const lost = (await admissions()).find((row) => row.provider_call_id === "v3:call-lost")!;
    expect(lost.state).toBe("answer_requested");
    const control = app.get(TelnyxCallControlService);
    // The real read goes through the LiveKit session; this suite freezes rooms without one.
    (control as unknown as { frozenMedia: () => Promise<unknown> }).frozenMedia = async () => ({
      kind: "sip", roomName: `room-${lost.call_id}`, endpointHost: "sip.acalys.test",
      username: "acalys-test", password: "test-sip-password", bindingId: "lksip_telnyx_fixture",
    });

    commands.length = 0;
    // Fresh: left to the request that just sent it.
    expect(await control.resendPendingAnswers()).toEqual({ resent: 0 });
    await sql`UPDATE inbound_call_admissions SET answer_requested_at = clock_timestamp() - interval '10 seconds' WHERE id = ${lost.id}`;
    expect(await control.resendPendingAnswers()).toEqual({ resent: 1 });
    expect(commands).toEqual([expect.objectContaining({ action: "transfer", callControlId: "v3:call-lost", commandId: `acalys-answer-${lost.id}` })]);

    // Past Telnyx's first-command timeout there is no ringing call left to connect.
    await sql`UPDATE inbound_call_admissions SET answer_requested_at = clock_timestamp() - interval '60 seconds' WHERE id = ${lost.id}`;
    commands.length = 0;
    expect(await control.resendPendingAnswers()).toEqual({ resent: 0 });
    expect(commands).toEqual([]);
  });

  it("prices a call once, as the sum of what its legs reported, after they have had time to", async () => {
    const call = (await admissions()).find((row) => row.provider_call_id === "v3:call-1")!;
    const cost = (payload: Record<string, unknown>) => event("call.cost", {
      status: "success", billed_duration_secs: 60,
      cost_parts: [{ call_part: "call-control", cost: "0.0100", currency: "USD" }], ...payload,
    });
    const callerLeg = cost({ total_cost: "0.0100" });
    expect((await deliver(callerLeg)).statusCode).toBe(200);
    expect((await deliver(callerLeg)).statusCode).toBe(200);
    // The leg Acalys placed into LiveKit costs too, and is credited to the caller's call.
    expect((await deliver(cost({ call_control_id: "v3:leg-b-1", client_state: telnyxLegState("v3:call-1"), total_cost: "0.0050" }))).statusCode)
      .toBe(200);
    // A leg of no call Acalys admitted is acknowledged, not kept.
    expect((await deliver(cost({ call_control_id: "v3:stranger", total_cost: "9.0000" }))).statusCode).toBe(200);
    const parts = await sql`SELECT provider_leg_id, cost_micros::int AS micros, currency FROM call_carrier_cost_parts
                            WHERE call_id = ${call.call_id} ORDER BY provider_leg_id`;
    expect(parts).toEqual([
      { provider_leg_id: "v3:call-1", micros: 10_000, currency: "USD" },
      { provider_leg_id: "v3:leg-b-1", micros: 5_000, currency: "USD" },
    ]);

    const facts = app.get(CarrierCallFactsService);
    await facts.sweep(50);
    // Too soon after the call ended: the legs may still be reporting.
    expect((await sql`SELECT cost_state FROM call_carrier_facts WHERE call_id = ${call.call_id}`)[0]).toMatchObject({ cost_state: "pending" });
    await sql`UPDATE call_carrier_facts SET next_fetch_at = clock_timestamp() - interval '1 second' WHERE call_id = ${call.call_id}`;
    // Ten minutes on, as far as the settle check can tell (the database's clock is untouched).
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 });
    try {
      await facts.sweep(50);
    } finally {
      vi.useRealTimers();
    }
    expect((await sql`SELECT cost_state, cost_micros::int AS micros, cost_currency FROM call_carrier_facts WHERE call_id = ${call.call_id}`)[0])
      .toEqual({ cost_state: "priced", micros: 15_000, cost_currency: "USD" });

    // A settled price is final: a leg that reports late is kept as evidence, and changes nothing.
    await deliver(cost({ call_control_id: "v3:leg-late", client_state: telnyxLegState("v3:call-1"), total_cost: "1.0000" }));
    expect((await sql`SELECT cost_micros::int AS micros FROM call_carrier_facts WHERE call_id = ${call.call_id}`)[0]).toEqual({ micros: 15_000 });
  });
});
