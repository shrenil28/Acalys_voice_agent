import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationAppWith, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { Database } from "../../src/common/db/database.js";
import { CALL_TRANSPORT_PROVIDER, type CallTransportProvider } from "../../src/modules/calls/call-transport-provider.js";
import { CallDispatchOrchestratorService } from "../../src/modules/calls/call-dispatch-orchestrator.service.js";
import { CallDispatcherService } from "../../src/modules/calls/call-dispatcher.service.js";
import { LiveKitWebCallTransportProvider } from "../../src/modules/runtime/livekit-web-call-transport.provider.js";
import { RuntimeExecutionService } from "../../src/modules/runtime/runtime-execution.service.js";
import { RuntimeProvisioningService } from "../../src/modules/runtime/runtime-provisioning.service.js";
import { RuntimeMediaReleaseService } from "../../src/modules/runtime/runtime-media-release.service.js";
import { RuntimeToolResolutionService } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import type {
  EnsureRuntimeAgentDispatchInput, EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter,
} from "../../src/modules/runtime/runtime-room-adapter.js";
import { OutboundDialService } from "../../src/modules/telephony/outbound/outbound-dial.service.js";
import { CarrierCallFactsService } from "../../src/modules/telephony/carrier-call-facts.service.js";
import { carrierCallFactsFactory, carrierUsageBinding } from "../../src/modules/telephony/providers/telephony-provider-adapters.js";
import { CarrierReconciliationService } from "../../src/modules/telephony/carrier-reconciliation.service.js";
import type {
  DialParticipantObservation, LiveKitOutboundDialPort, OutboundDialRequest, OutboundDialResult, ReferRequest, ReferResult,
} from "../../src/modules/telephony/outbound/outbound-dial.port.js";
import { CallTransferService } from "../../src/modules/telephony/transfer/call-transfer.service.js";
import type { ResolvedTransferDestination } from "../../src/modules/telephony/transfer/transfer-destination.js";
import { outboundTrunkSecretAad } from "../../src/modules/telephony/outbound/outbound-trunk-aad.js";
import {
  carrierTerminationDomain, desiredOutboundTrunkSpec, newOutboundSipPassword, outboundTrunkSpecRevision,
} from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";

// Outbound calling is a deployment switch; this suite is the deployment that has it on. Hoisted
// above the imports, because configuration is read (and cached) as the application loads.
vi.hoisted(() => { process.env.TELEPHONY_OUTBOUND_ENABLED = "true"; });

const RUNTIME_SERVER = "wss://outbound-runtime.test.invalid";

class FakeRoomAdapter implements RuntimeRoomAdapter {
  readonly provider = "livekit" as const;
  readonly serverUrl = RUNTIME_SERVER;
  private dispatches = 0;
  async ensureRoom(_input: EnsureRuntimeRoomInput): Promise<void> {}
  async ensureAgentDispatch(_input: EnsureRuntimeAgentDispatchInput): Promise<{ dispatchId: string }> {
    this.dispatches += 1;
    return { dispatchId: `AD_outbound_${this.dispatches}` };
  }
  async mintParticipant(_input: MintRuntimeParticipantInput) {
    return { participantToken: "signed-token", expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(): Promise<void> {}
  /** Rooms deleted, in order: deleting a room is what hangs a Call's media up. */
  deleted: string[] = [];
  /** The next deletion of this room fails, as a provider outage would. */
  failNextDeleteOf: string | null = null;
  async deleteRoom(roomName: string): Promise<void> {
    if (this.failNextDeleteOf === roomName) {
      this.failNextDeleteOf = null;
      throw new Error("livekit unavailable");
    }
    this.deleted.push(roomName);
  }
}

/** A dialer that records every INVITE it is asked to place and answers as scripted. */
class FakeDialer implements LiveKitOutboundDialPort {
  dials: OutboundDialRequest[] = [];
  result: () => Promise<OutboundDialResult> = async () => ({ kind: "answered", sipCallId: "SCL_answered" });
  participant: DialParticipantObservation = { kind: "absent" };
  async dial(request: OutboundDialRequest): Promise<OutboundDialResult> {
    this.dials.push(request);
    return this.result();
  }
  async observeParticipant(): Promise<DialParticipantObservation> {
    return this.participant;
  }
  refers: ReferRequest[] = [];
  referResult: () => Promise<ReferResult> = async () => ({ kind: "transferred" });
  async refer(request: ReferRequest): Promise<ReferResult> {
    this.refers.push(request);
    return this.referResult();
  }
  /** Room control calls, in order: hold, subscription changes and hang-ups. */
  controls: string[] = [];
  async hold(_room: string, identity: string, held: boolean): Promise<void> {
    this.controls.push(`hold:${identity}:${held}`);
  }
  async setAudioSubscription(_room: string, subscriber: string, publisher: string, subscribe: boolean): Promise<void> {
    this.controls.push(`hear:${subscriber}<-${publisher}:${subscribe}`);
  }
  async removeParticipant(_room: string, identity: string): Promise<void> {
    this.controls.push(`remove:${identity}`);
  }
}

describe.sequential("outbound phone calling", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let cookie: string;
  let orgId: string;
  let assistantId: string;
  let dials: OutboundDialService;
  let dialer: FakeDialer;
  let orchestrator: CallDispatchOrchestratorService;
  let executions: RuntimeExecutionService;
  let inner: CallTransportProvider;
  let rooms: FakeRoomAdapter;
  let media: RuntimeMediaReleaseService;
  const accountId = "telacct_outbound_calls";
  const phoneNumberId = "pn_outbound_calls";
  const callerNumber = "+14155557000";
  let bindingId: string;

  // Admission reads capabilities through the container's transport; delegate to the real one
  // built below, once the services it needs exist.
  const transport: CallTransportProvider = {
    get capabilities() { return inner.capabilities; },
    dispatch: (input) => inner.dispatch(input),
    getStatus: (input) => inner.getStatus(input),
    cancel: (input) => inner.cancel(input),
  };

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const tick = () => orchestrator.runOnce("outbound-orchestrator");

  async function callRow(callId: string) {
    return (await sql<Array<Record<string, any>>>`SELECT * FROM calls WHERE id = ${callId}`)[0]!;
  }
  async function attemptRow(callId: string) {
    return (await sql<Array<Record<string, any>>>`SELECT * FROM call_outbound_dial_attempts WHERE call_id = ${callId}`)[0];
  }
  async function sessionFor(callId: string) {
    return (await sql<Array<Record<string, any>>>`SELECT * FROM runtime_sessions WHERE call_id = ${callId}`)[0];
  }

  async function placeCall(destination: string, number = phoneNumberId): Promise<string> {
    const response = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { assistantId, phoneNumberId: number, customer: { number: destination } },
    });
    expect(response.statusCode, response.body).toBe(201);
    return response.json().id;
  }

  /** Dispatch the Call and have a media worker claim its runtime, as the real worker would. */
  async function dispatchedAndClaimed(callId: string) {
    await tick();
    const session = await sessionFor(callId);
    expect(session?.state).toBe("ready");
    const claim = await executions.claim(session!.id, "outbound-worker", `job-${callId}`);
    return {
      sessionId: session!.id,
      attempt: claim.attempt,
      workerId: "outbound-worker",
      jobId: `job-${callId}`,
      leaseToken: claim.leaseToken,
    };
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationAppWith([{ token: CALL_TRANSPORT_PROVIDER, value: transport }]);
    sql = postgres(process.env.DATABASE_URL!, { max: 4, prepare: false });
    dials = app.get(OutboundDialService);
    dialer = new FakeDialer();
    dials.dialers = async () => dialer;
    dials.reconcilePollMs = 5;
    rooms = new FakeRoomAdapter();
    const provisioning = new RuntimeProvisioningService(
      app.get(Database), rooms, app.get(RuntimeToolResolutionService), undefined, dials,
    );
    media = new RuntimeMediaReleaseService(app.get(Database), provisioning);
    inner = new LiveKitWebCallTransportProvider(provisioning, dials, media);
    orchestrator = new CallDispatchOrchestratorService(app.get(CallDispatcherService), transport, {
      pollIntervalMs: 1_000, maxClaimsPerTick: 5, maxLocalInFlight: 50, maxConcurrentPerTick: 10,
      claimLeaseMs: 60_000, heartbeatExtensionMs: 60_000, notFoundDefinitiveThreshold: 3, maxUnconfirmedDwellMs: 60_000,
    });
    executions = app.get(RuntimeExecutionService);

    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "outbound-calls@example.test", password: "correct-horse-battery-staple", organizationName: "Outbound Calls" },
    });
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = signup.json().organization.id;
    const created = await inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: "Outbound" } });
    assistantId = created.json().id;
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);

    const encryption = app.get(EncryptionService);
    const accountSeal = encryption.encrypt(
      JSON.stringify({ accountSid: `AC${"f".repeat(32)}`, authToken: "carrier-token" }),
      telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (id, org_id, provider_key, name, normalized_name,
        secret_ciphertext, secret_iv, secret_tag, encryption_key_version)
      VALUES (${accountId}, ${orgId}, 'twilio', 'Outbound', 'outbound',
        ${accountSeal.ciphertext}, ${accountSeal.iv}, ${accountSeal.tag}, ${accountSeal.keyVersion})
    `;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES (${phoneNumberId}, ${orgId}, 'twilio', ${callerNumber}, 'Outbound line', 'requires_setup', ${accountId})
    `;
    // The operator's enablement, generous enough that only the policy cases below meet a limit.
    await sql`
      INSERT INTO organization_outbound_calling_policies
        (org_id, enabled, allowed_country_codes, calls_per_minute, daily_minutes_cap, updated_by)
      VALUES (${orgId}, true, ARRAY['1'], 1000, 100000, 'integration-operator')
    `;
    bindingId = "lkout_outbound_calls";
    const revision = outboundTrunkSpecRevision(desiredOutboundTrunkSpec({
      bindingId, provider: "twilio", callerNumbers: [callerNumber], secretGeneration: 1,
    }));
    const password = encryption.encrypt(newOutboundSipPassword(), outboundTrunkSecretAad(orgId, bindingId));
    await sql`
      INSERT INTO telephony_outbound_trunk_bindings (
        id, org_id, provider_key, telephony_provider_account_id, project_source, project_credential_id,
        project_server_url, carrier_domain_name, sip_password_ciphertext, sip_password_iv, sip_password_tag,
        sip_password_key_version, secret_generation, carrier_secret_generation, livekit_secret_generation,
        desired_revision, observed_revision, status, carrier_trunk_sid, carrier_credential_list_sid, livekit_trunk_id
      ) VALUES (
        ${bindingId}, ${orgId}, 'twilio', ${accountId}, 'platform', NULL, ${RUNTIME_SERVER},
        ${carrierTerminationDomain(bindingId)}, ${password.ciphertext}, ${password.iv}, ${password.tag},
        ${password.keyVersion}, 1, 1, 1, ${revision}, ${revision}, 'ready', 'TK1', 'CL1', 'ST_outbound'
      )
    `;
  }, 180_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await app?.close();
  });

  it("refuses a number no carrier account backs", async () => {
    await sql`INSERT INTO phone_numbers (id, org_id, provider, number, name)
              VALUES ('pn_outbound_legacy', ${orgId}, 'twilio', '+14155557001', 'Legacy line')`;
    const response = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { assistantId, phoneNumberId: "pn_outbound_legacy", customer: { number: "+14155550199" } },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("PHONE_NUMBER_NOT_DIALABLE");
  });

  it("freezes the dial with the runtime, rings only after the agent is in, and answers once", async () => {
    const callId = await placeCall("+14155550101");
    expect(await callRow(callId)).toMatchObject({
      status: "queued", telephony_credential_source: "provider_account", caller_number: callerNumber,
    });

    const authority = await dispatchedAndClaimed(callId);
    expect(await attemptRow(callId)).toMatchObject({
      state: "awaiting_runtime", outbound_trunk_binding_id: bindingId, livekit_trunk_id: "ST_outbound",
      destination_number: "+14155550101", caller_number: callerNumber, participant_identity: `acalys-dial-${callId}`,
      ringing_timeout_seconds: 30,
      // The Assistant's own limit (600s default) plus grace, so LiveKit's hard stop never
      // pre-empts the Assistant's graceful end.
      max_call_duration_seconds: 630,
    });
    // The agent is not in the room yet from the dial's point of view: nothing was dialed.
    expect(dialer.dials).toHaveLength(0);
    await tick();
    expect((await callRow(callId)).status).toBe("queued");

    let answer!: () => void;
    dialer.result = () => new Promise((resolve) => { answer = () => resolve({ kind: "answered", sipCallId: "SCL_1" }); });
    const dialing = dials.dial(authority);
    await expect.poll(async () => (await attemptRow(callId))?.state).toBe("dialing");
    await tick();
    expect((await callRow(callId)).status).toBe("ringing");

    answer();
    expect(await dialing).toEqual({ kind: "answered", participantIdentity: `acalys-dial-${callId}` });
    expect(dialer.dials).toHaveLength(1);
    expect(dialer.dials[0]).toMatchObject({
      trunkId: "ST_outbound", destination: "+14155550101", callerNumber, participantIdentity: `acalys-dial-${callId}`,
      roomName: (await sessionFor(callId))!.provider_room_name,
    });
    await tick();
    expect((await callRow(callId)).status).toBe("in-progress");

    // A re-claimed worker (crash, restart) never dials again.
    expect(await dials.dial(authority)).toMatchObject({ kind: "answered" });
    expect(dialer.dials).toHaveLength(1);

    await executions.finish(authority, { reason: "participant_left" });
    await tick();
    expect(await callRow(callId)).toMatchObject({ status: "ended", ended_reason: "runtime_participant_left" });
    expect(await attemptRow(callId)).toMatchObject({ state: "answered", livekit_sip_call_id: "SCL_1" });
  });

  it.each([
    [486, "busy", "customer_busy"],
    [480, "no_answer", "customer_did_not_answer"],
    [603, "declined", "customer_declined"],
    [404, "invalid_destination", "invalid_destination"],
  ] as const)("settles SIP %s as %s and ends the Call without the Assistant speaking", async (status, state, reason) => {
    const callId = await placeCall(`+1415555${String(status).padStart(4, "0")}`);
    const authority = await dispatchedAndClaimed(callId);
    dialer.result = async () => ({ kind: "rejected", sipStatusCode: status });
    expect(await dials.dial(authority)).toEqual({ kind: "not_connected", state });
    expect(await attemptRow(callId)).toMatchObject({ state, sip_status_code: status });
    await executions.finish(authority, { reason });
    await tick();
    expect(await callRow(callId)).toMatchObject({ status: "ended", ended_reason: `runtime_${reason}` });
  });

  it("resolves a lost dial response from the room, and never redials it", async () => {
    const answered = await placeCall("+14155550131");
    const first = await dispatchedAndClaimed(answered);
    const before = dialer.dials.length;
    dialer.result = async () => ({ kind: "ambiguous" });
    dialer.participant = { kind: "present", callStatus: "active", carrierCallId: "CA_twilio" };
    expect(await dials.dial(first)).toMatchObject({ kind: "answered" });
    expect(await attemptRow(answered)).toMatchObject({ state: "answered", carrier_call_id: "CA_twilio" });

    const unknown = await placeCall("+14155550132");
    const second = await dispatchedAndClaimed(unknown);
    dialer.participant = { kind: "absent" };
    expect(await dials.dial(second)).toEqual({ kind: "not_connected", state: "outcome_unknown" });
    expect(await attemptRow(unknown)).toMatchObject({ state: "outcome_unknown", failure_code: "dial_outcome_unknown" });
    expect(dialer.dials.length - before).toBe(2);
    // Asking again settles on what is recorded; it does not place a second INVITE.
    expect(await dials.dial(second).catch(() => "authority")).toEqual({ kind: "not_connected", state: "outcome_unknown" });
    expect(dialer.dials.length - before).toBe(2);
  });

  it("recovers a dial whose worker died mid-ring by observing, not dialing", async () => {
    const callId = await placeCall("+14155550141");
    const authority = await dispatchedAndClaimed(callId);
    // The worker committed intent and died before hearing back.
    await sql`UPDATE call_outbound_dial_attempts SET state = 'dialing', dial_requested_at = clock_timestamp()
               WHERE call_id = ${callId}`;
    const before = dialer.dials.length;
    dialer.participant = { kind: "present", callStatus: "active", carrierCallId: null };
    expect(await dials.dial(authority)).toMatchObject({ kind: "answered" });
    expect(dialer.dials.length).toBe(before);
  });

  it("settles a dial as canceled when its Call is cancelled while ringing", async () => {
    const callId = await placeCall("+14155550151");
    const authority = await dispatchedAndClaimed(callId);
    let answer!: () => void;
    dialer.result = () => new Promise((resolve) => { answer = () => resolve({ kind: "answered", sipCallId: "SCL_late" }); });
    const dialing = dials.dial(authority);
    await expect.poll(async () => (await attemptRow(callId))?.state).toBe("dialing");
    await app.get(CallDispatcherService).cancelCall(orgId, callId, { actorType: "user", reason: "test.cancel" });
    expect(await attemptRow(callId)).toMatchObject({ state: "canceled" });
    answer();
    // The late answer cannot overwrite the cancellation.
    expect(await dialing).toEqual({ kind: "not_connected", state: "canceled" });
  });

  it("asks for the outbound path when it is not ready, without losing that request to the rollback", async () => {
    await sql`UPDATE telephony_outbound_trunk_bindings SET status = 'provisioning' WHERE id = ${bindingId}`;
    try {
      const callId = await placeCall("+14155550161");
      await tick();
      expect(await sessionFor(callId)).toBeUndefined();
      expect(await attemptRow(callId)).toBeUndefined();
      const jobs = await sql`SELECT count(*)::int AS n FROM durable_jobs
                              WHERE kind = 'telephony.outbound_trunk.ensure' AND payload->>'accountId' = ${accountId}
                                AND state IN ('pending', 'leased', 'retry_wait')`;
      expect(jobs[0]!.n).toBe(1);
    } finally {
      await sql`UPDATE telephony_outbound_trunk_bindings SET status = 'ready' WHERE id = ${bindingId}`;
    }
  });


  describe("organization policy", () => {
    const setPolicy = (values: { enabled?: boolean; callsPerMinute?: number; dailyMinutesCap?: number }) => sql`
      UPDATE organization_outbound_calling_policies
         SET enabled = ${values.enabled ?? true},
             calls_per_minute = ${values.callsPerMinute ?? 1000},
             daily_minutes_cap = ${values.dailyMinutesCap ?? 100000},
             updated_at = clock_timestamp()
       WHERE org_id = ${orgId}`;

    const refusedAtAdmission = async (destination: string) => {
      const response = await inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
        payload: { assistantId, phoneNumberId, customer: { number: destination } },
      });
      return { status: response.statusCode, error: response.json().error };
    };

    it("refuses an organization that has not been enabled", async () => {
      await setPolicy({ enabled: false });
      try {
        expect(await refusedAtAdmission("+14155550201")).toMatchObject({
          status: 403, error: { code: "OUTBOUND_CALLING_NOT_ENABLED" },
        });
      } finally {
        await setPolicy({});
      }
    });

    it("refuses countries outside the allowlist and blocked ranges inside it, without echoing the number", async () => {
      const foreign = await refusedAtAdmission("+447700900123");
      expect(foreign).toMatchObject({ status: 422, error: { code: "OUTBOUND_DESTINATION_NOT_ALLOWED", details: { reason: "country_not_allowed", index: 0 } } });
      expect(JSON.stringify(foreign)).not.toContain("447700900123");
      expect(await refusedAtAdmission("+19005550123")).toMatchObject({
        status: 422, error: { details: { reason: "blocked_range" } },
      });
    });

    it("refuses emergency numbers in every form, saying Acalys is not an emergency-calling service", async () => {
      for (const destination of ["+19115550100", "+1911"]) {
        const refused = await refusedAtAdmission(destination);
        expect(refused.status, destination).toBe(422);
        expect(JSON.stringify(refused.error), destination).toContain("not an emergency-calling service");
      }
      const response = await inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
        payload: { assistantId, phoneNumberId, customer: { number: "911", numberE164CheckEnabled: false } },
      });
      expect(response.statusCode).toBe(422);
      expect(response.body).toContain("not an emergency-calling service");
      const [{ n }] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM calls WHERE customer->>'number' IN ('911', '+1911', '+19115550100')`;
      expect(n).toBe(0);
    });

    it("re-checks at dial time: a policy withdrawn after admission stops the dial", async () => {
      const callId = await placeCall("+14155550211");
      await setPolicy({ enabled: false });
      try {
        await tick();
        expect(await attemptRow(callId)).toBeUndefined();
        expect(await sessionFor(callId)).toBeUndefined();
        const [attempt] = await sql`SELECT failure_code FROM call_dispatch_attempts WHERE call_id = ${callId}`;
        expect(attempt!.failure_code).toBe("OUTBOUND_CALLING_NOT_ENABLED");
      } finally {
        await setPolicy({});
      }
    });

    it("holds dials beyond the per-minute rate for retry", async () => {
      const [recent] = await sql`SELECT count(*)::int AS n FROM call_outbound_dial_attempts
                                  WHERE org_id = ${orgId} AND created_at > clock_timestamp() - interval '1 minute'`;
      await setPolicy({ callsPerMinute: Math.max(1, recent!.n) });
      try {
        const callId = await placeCall("+14155550221");
        await tick();
        expect(await attemptRow(callId)).toBeUndefined();
        const [job] = await sql`SELECT state FROM call_dispatch_jobs WHERE call_id = ${callId}`;
        expect(job!.state).toBe("retry_wait");
      } finally {
        await setPolicy({});
      }
    });

    it("refuses a dial whose worst case no longer fits today's minutes", async () => {
      // Each dial reserves its maximum (600s + 30s grace = 11 minutes) until its Call settles.
      await setPolicy({ dailyMinutesCap: 1 });
      try {
        const callId = await placeCall("+14155550231");
        await tick();
        expect(await attemptRow(callId)).toBeUndefined();
        const [attempt] = await sql`SELECT failure_code FROM call_dispatch_attempts WHERE call_id = ${callId}`;
        expect(attempt!.failure_code).toBe("OUTBOUND_DAILY_MINUTES_EXHAUSTED");
      } finally {
        await setPolicy({});
      }
    });
  });

  describe("automatic voicemail detection result", () => {
    const machine = {
      answerKind: "machine", reason: "beep", confidence: 0.9, beepObserved: true, deliveryOutcome: "voicemail_left",
      monitoringSeconds: 12.5, classifications: [{ providerKey: "openai", count: 2 }],
    } as const;

    it("records the verdict once, fenced by the live lease, and meters detection as its own category", async () => {
      const callId = await placeCall("+14155550181");
      const authority = await dispatchedAndClaimed(callId);

      const staleLease = authority.leaseToken.replace(/.$/, (last) => (last === "A" ? "B" : "A"));
      await expect(executions.recordVoicemailDetection({ ...authority, leaseToken: staleLease }, machine))
        .rejects.toMatchObject({ code: "RUNTIME_EXECUTION_LEASE_STALE" });
      expect((await callRow(callId)).answer_kind).toBeNull();

      expect(await executions.recordVoicemailDetection(authority, machine)).toEqual({ recorded: true });
      const row = await callRow(callId);
      expect(row).toMatchObject({
        answer_kind: "machine", answer_detection_source: "runtime-detector", voicemail_detection_reason: "beep",
        voicemail_beep_observed: true, voicemail_delivery_outcome: "voicemail_left",
      });
      expect(row.answer_detection_confidence).toBeCloseTo(0.9);
      // `ended_reason` is not where a machine answer lives.
      expect(row.ended_reason).toBeNull();

      const usage = await sql`SELECT provider_key, unit, quantity::float AS quantity, account_kind, resource_id
                                FROM provider_usage_events
                               WHERE resource_kind = 'voicemail_detection' AND resource_id = ${callId}
                               ORDER BY provider_key`;
      expect(usage).toEqual([
        { provider_key: "acalys", unit: "seconds", quantity: 12.5, account_kind: "platform", resource_id: callId },
        { provider_key: "openai", unit: "requests", quantity: 2, account_kind: "platform", resource_id: callId },
      ]);

      // A second verdict (a retry, a racing path) cannot rewrite the first.
      expect(await executions.recordVoicemailDetection(authority, {
        ...machine, answerKind: "human", reason: "human_speech", deliveryOutcome: null,
        monitoringSeconds: 0, classifications: [],
      })).toEqual({ recorded: false });
      expect(await callRow(callId)).toMatchObject({ answer_kind: "machine", voicemail_detection_reason: "beep" });
      await expect(sql`UPDATE calls SET voicemail_delivery_outcome = 'delivery_failed' WHERE id = ${callId}`)
        .rejects.toMatchObject({ code: "23514" });

      await executions.finish(authority, { reason: "voicemail_detected" });
      await tick();
      expect(await callRow(callId)).toMatchObject({ status: "ended", ended_reason: "runtime_voicemail_detected" });
    });

    it("never records a delivery on a person, and records a human verdict without one", async () => {
      const callId = await placeCall("+14155550182");
      const authority = await dispatchedAndClaimed(callId);
      expect(await executions.recordVoicemailDetection(authority, {
        ...machine, answerKind: "human", reason: "human_speech", beepObserved: false, monitoringSeconds: 1.2,
        classifications: [],
      })).toEqual({ recorded: true });
      expect(await callRow(callId)).toMatchObject({
        answer_kind: "human", voicemail_detection_reason: "human_speech", voicemail_beep_observed: false,
        voicemail_delivery_outcome: null,
      });
      await executions.finish(authority, { reason: "participant_left" });
      await tick();
    });

    it("refuses a detector result without detector provenance or a delivery on a non-machine", async () => {
      const callId = await placeCall("+14155550183");
      await expect(sql`UPDATE calls SET voicemail_detection_reason = 'beep', voicemail_beep_observed = true
                        WHERE id = ${callId}`).rejects.toMatchObject({ code: "23514" });
      await expect(sql`UPDATE calls SET answer_kind = 'unknown', answer_detection_source = 'runtime-detector',
                              answer_detection_at = clock_timestamp(), voicemail_detection_reason = 'checkpoints_exhausted',
                              voicemail_beep_observed = false, voicemail_delivery_outcome = 'no_message'
                        WHERE id = ${callId}`).rejects.toMatchObject({ code: "23514" });
      await expect(sql`UPDATE calls SET answer_kind = 'machine', answer_detection_source = 'twilio-amd',
                              answer_detection_at = clock_timestamp(), voicemail_detection_reason = 'beep',
                              voicemail_beep_observed = true
                        WHERE id = ${callId}`).rejects.toMatchObject({ code: "23514" });
      await expect(sql`UPDATE calls SET voicemail_detection_reason = 'raw transcript text', voicemail_beep_observed = true,
                              answer_kind = 'machine', answer_detection_source = 'runtime-detector',
                              answer_detection_at = clock_timestamp()
                        WHERE id = ${callId}`).rejects.toMatchObject({ code: "23514" });
      await app.get(CallDispatcherService).cancelCall(orgId, callId, { actorType: "user", reason: "test.cancel" });
    });
  });

  describe("transferring a live call", () => {
    let transfers: CallTransferService;
    const destination = (overrides: Partial<ResolvedTransferDestination> = {}): ResolvedTransferDestination => ({
      id: "sales", kind: "phone", target: "+14155550400", extension: "", callerId: null, messageToCustomer: "",
      description: "", mode: "blind-transfer", verb: "dial", fallbackMessage: "", endCallIfTransferFails: false, briefing: "", ...overrides,
    });
    const transferRow = async (id: string) =>
      (await sql<Array<Record<string, any>>>`SELECT * FROM call_transfers WHERE id = ${id}`)[0]!;
    const liveCall = async (destinationNumber: string) => {
      const callId = await placeCall(destinationNumber);
      const authority = await dispatchedAndClaimed(callId);
      dialer.result = async () => ({ kind: "answered", sipCallId: `SCL_${destinationNumber}` });
      expect(await dials.dial(authority)).toMatchObject({ kind: "answered" });
      return { callId, authority };
    };
    const request = (dest: ResolvedTransferDestination) => ({
      toolId: "tool_xfer", toolVersionId: "tv_xfer", destination: dest, callerParticipantIdentity: "caller-leg", remainingSeconds: 300,
    });

    beforeAll(() => {
      transfers = app.get(CallTransferService);
      transfers.ports = async () => dialer;
    });

    it("bridges a dialled destination into the room, once, presenting the organization's own number", async () => {
      const { authority } = await liveCall("+14155550401");
      const before = dialer.dials.length;
      dialer.result = async () => ({ kind: "answered", sipCallId: "SCL_xfer" });
      const result = await transfers.transfer(authority, request(destination({ extension: "12w3" })));
      expect(result).toMatchObject({ kind: "bridged" });
      const id = (result as { transferId: string }).transferId;
      const leg = dialer.dials.slice(before)[0]!;
      expect(leg).toMatchObject({
        trunkId: "ST_outbound", destination: "+14155550400", callerNumber, participantIdentity: `acalys-xfer-${id}`,
        dtmf: "12w3", maxCallDurationSeconds: 330,
      });
      expect(await transferRow(id)).toMatchObject({ state: "bridged", verb: "dial", caller_id: callerNumber });

      // One live transfer per call: a second request while bridged is refused, not queued.
      expect(await transfers.transfer(authority, request(destination()))).toEqual({
        kind: "failed", transferId: null, code: "transfer_in_progress",
      });
      await transfers.closeForSession(authority.sessionId);
      expect(await transferRow(id)).toMatchObject({ state: "completed" });
      await executions.finish(authority, { reason: "participant_left" });
      await tick();
    });

    it("dials through a Telnyx trunk, and refuses a REFER there before anything is sent", async () => {
      // A second carrier account in the same organization: Telnyx, with its own number and trunk.
      const telnyxAccount = "telacct_outbound_telnyx";
      const telnyxNumber = "pn_outbound_telnyx";
      const telnyxBinding = "lkout_outbound_telnyx";
      const encryption = app.get(EncryptionService);
      const sealed = encryption.encrypt(
        JSON.stringify({ apiKey: `KEY${"r".repeat(40)}`, publicKey: Buffer.alloc(32, 3).toString("base64") }),
        telephonyProviderAccountSecretAad(orgId, telnyxAccount),
      );
      await sql`INSERT INTO telephony_provider_accounts (id, org_id, provider_key, name, normalized_name,
                  secret_ciphertext, secret_iv, secret_tag, encryption_key_version)
                VALUES (${telnyxAccount}, ${orgId}, 'telnyx', 'Outbound Telnyx', 'outbound telnyx',
                        ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})`;
      await sql`INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
                VALUES (${telnyxNumber}, ${orgId}, 'telnyx', '+14155550499', 'Telnyx line', 'requires_setup', ${telnyxAccount})`;
      const revision = outboundTrunkSpecRevision(desiredOutboundTrunkSpec({
        bindingId: telnyxBinding, provider: "telnyx", callerNumbers: ["+14155550499"], secretGeneration: 1, allowedCountryCodes: ["1"],
      }));
      const password = encryption.encrypt(newOutboundSipPassword(), outboundTrunkSecretAad(orgId, telnyxBinding));
      await sql`
        INSERT INTO telephony_outbound_trunk_bindings (
          id, org_id, provider_key, telephony_provider_account_id, project_source, project_credential_id,
          project_server_url, carrier_domain_name, sip_password_ciphertext, sip_password_iv, sip_password_tag,
          sip_password_key_version, secret_generation, carrier_secret_generation, livekit_secret_generation,
          desired_revision, observed_revision, status, carrier_trunk_sid, carrier_credential_list_sid, livekit_trunk_id
        ) VALUES (
          ${telnyxBinding}, ${orgId}, 'telnyx', ${telnyxAccount}, 'platform', NULL, ${RUNTIME_SERVER},
          'sip.telnyx.com', ${password.ciphertext}, ${password.iv}, ${password.tag},
          ${password.keyVersion}, 1, 1, 1, ${revision}, ${revision}, 'ready', 'ovp_1', 'cc_1', 'ST_telnyx'
        )
      `;

      const callId = await placeCall("+14155550409", telnyxNumber);
      const authority = await dispatchedAndClaimed(callId);
      const dialsBefore = dialer.dials.length;
      dialer.result = async () => ({ kind: "answered", sipCallId: "SCL_telnyx" });
      expect(await dials.dial(authority)).toMatchObject({ kind: "answered" });
      expect(dialer.dials.slice(dialsBefore)[0]).toMatchObject({
        trunkId: "ST_telnyx", destination: "+14155550409", callerNumber: "+14155550499",
      });

      const refersBefore = dialer.refers.length;
      expect(await transfers.transfer(authority, request(destination({ verb: "refer" })))).toEqual({
        kind: "failed", transferId: null, code: "transfer_refer_unsupported",
      });
      expect(dialer.refers.length).toBe(refersBefore);
      expect(await sql`SELECT id FROM call_transfers WHERE call_id = ${callId}`).toHaveLength(0);
      await executions.finish(authority, { reason: "participant_left" });
      await tick();
    });

    it("hands the caller over with a REFER, and reports a refusal by its SIP status", async () => {
      const { authority } = await liveCall("+14155550402");
      dialer.referResult = async () => ({ kind: "rejected", sipStatusCode: 486 });
      const busy = await transfers.transfer(authority, request(destination({ verb: "refer" })));
      expect(busy).toMatchObject({ kind: "failed", code: "transfer_busy", sipStatusCode: 486 });
      expect(dialer.refers.at(-1)).toMatchObject({ participantIdentity: "caller-leg", transferTo: "tel:+14155550400" });

      dialer.referResult = async () => ({ kind: "transferred" });
      const referred = await transfers.transfer(authority, request(destination({ verb: "refer", target: "+14155550403" })));
      expect(referred).toMatchObject({ kind: "referred" });
      expect(await transferRow((referred as { transferId: string }).transferId)).toMatchObject({ state: "referred", verb: "refer" });
      await executions.finish(authority, { reason: "transferred" });
      await tick();
    });

    it("refuses what the organization's policy refuses, and a caller ID it does not own", async () => {
      const { authority } = await liveCall("+14155550404");
      const before = dialer.dials.length;
      expect(await transfers.transfer(authority, request(destination({ target: "+442071234567" }))))
        .toMatchObject({ kind: "failed", code: "transfer_destination_not_allowed" });
      expect(await transfers.transfer(authority, request(destination({ callerId: "+14155559999" }))))
        .toMatchObject({ kind: "failed", code: "transfer_caller_id_not_owned" });
      await sql`UPDATE organization_outbound_calling_policies SET daily_minutes_cap = 1 WHERE org_id = ${orgId}`;
      try {
        expect(await transfers.transfer(authority, request(destination())))
          .toMatchObject({ kind: "failed", code: "transfer_minutes_exhausted" });
      } finally {
        await sql`UPDATE organization_outbound_calling_policies SET daily_minutes_cap = 100000 WHERE org_id = ${orgId}`;
      }
      await sql`UPDATE organization_outbound_calling_policies SET enabled = false WHERE org_id = ${orgId}`;
      try {
        expect(await transfers.transfer(authority, request(destination())))
          .toMatchObject({ kind: "failed", code: "transfer_not_enabled" });
      } finally {
        await sql`UPDATE organization_outbound_calling_policies SET enabled = true WHERE org_id = ${orgId}`;
      }
      // Nothing refused ever reached the carrier or left a row.
      expect(dialer.dials.length).toBe(before);
      expect(await sql`SELECT id FROM call_transfers WHERE runtime_session_id = ${authority.sessionId}`).toHaveLength(0);
      await executions.finish(authority, { reason: "participant_left" });
      await tick();
    });

    it("stops after three attempts on one call, and never acts for a worker that lost the call", async () => {
      const { authority } = await liveCall("+14155550405");
      dialer.result = async () => ({ kind: "rejected", sipStatusCode: 480 });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(await transfers.transfer(authority, request(destination()))).toMatchObject({ kind: "failed", code: "transfer_no_answer" });
      }
      expect(await transfers.transfer(authority, request(destination()))).toMatchObject({ kind: "failed", code: "transfer_limit_reached" });
      await expect(transfers.transfer({ ...authority, leaseToken: authority.leaseToken.replace(/.$/, (c) => (c === "A" ? "B" : "A")) }, request(destination())))
        .rejects.toMatchObject({ code: "TRANSFER_AUTHORITY_LOST" });
      await executions.finish(authority, { reason: "participant_left" });
      await tick();
    });

    it("warm: holds the caller before ringing, isolates the destination, then hands over", async () => {
      const { authority } = await liveCall("+14155550408");
      dialer.controls.length = 0;
      dialer.result = async () => {
        dialer.controls.push("dial");
        return { kind: "answered", sipCallId: "SCL_warm" };
      };
      const consulting = await transfers.transfer(authority, request(destination({ mode: "warm-transfer" })));
      expect(consulting).toMatchObject({ kind: "consulting" });
      const { transferId, participantIdentity } = consulting as { transferId: string; participantIdentity: string };
      expect(dialer.controls).toEqual(["hold:caller-leg:true", "dial", `hear:${participantIdentity}<-caller-leg:false`]);
      expect(await transferRow(transferId)).toMatchObject({ state: "consulting", settled_at: null });
      expect((await transferRow(transferId)).answered_at).not.toBeNull();

      dialer.controls.length = 0;
      expect(await transfers.handOver(authority, transferId, "caller-leg")).toMatchObject({ kind: "bridged", transferId });
      expect(dialer.controls).toEqual([`hear:${participantIdentity}<-caller-leg:true`, "hold:caller-leg:false"]);
      expect(await transferRow(transferId)).toMatchObject({ state: "bridged" });
      await transfers.closeForSession(authority.sessionId);
      await executions.finish(authority, { reason: "transferred" });
      await tick();
    });

    it("warm: a destination that is not reached never hears the caller, and the caller comes off hold", async () => {
      const { authority } = await liveCall("+14155550409");
      dialer.controls.length = 0;
      dialer.result = async () => ({ kind: "rejected", sipStatusCode: 480 });
      expect(await transfers.transfer(authority, request(destination({ mode: "warm-transfer" }))))
        .toMatchObject({ kind: "failed", code: "transfer_no_answer" });
      expect(dialer.controls).toEqual(["hold:caller-leg:true", "hold:caller-leg:false"]);

      dialer.result = async () => ({ kind: "answered", sipCallId: "SCL_warm2" });
      const consulting = await transfers.transfer(authority, request(destination({ mode: "warm-transfer" })));
      const { transferId, participantIdentity } = consulting as { transferId: string; participantIdentity: string };
      dialer.controls.length = 0;
      await transfers.abandon(authority, transferId, "caller-leg", "transfer_destination_left");
      expect(dialer.controls).toEqual(["hold:caller-leg:false", `remove:${participantIdentity}`]);
      expect(await transferRow(transferId)).toMatchObject({ state: "failed", failure_code: "transfer_destination_left" });

      // Consulting is for warm transfers only; the database refuses anything else.
      dialer.result = async () => ({ kind: "rejected", sipStatusCode: 486 });
      const blind = await transfers.transfer(authority, request(destination()));
      await expect(sql`UPDATE call_transfers SET state = 'consulting' WHERE id = ${(blind as { transferId: string }).transferId}`)
        .rejects.toMatchObject({ code: "23514" });
      await executions.finish(authority, { reason: "participant_left" });
      await tick();
    });

    it("tells the carrier to connect a REFER only while Acalys is sending it, and only to its own target", async () => {
      const { callId, authority } = await liveCall("+14155550407");
      // The carrier knows this call by its own id; an inbound admission is what maps it back.
      await sql`INSERT INTO inbound_call_admissions (id, provider, provider_call_id, org_id, phone_number_id, call_id, state, failure_code)
                VALUES (${`inadm_refer_${Date.now()}`}, 'twilio', 'CA_refer_parent', ${orgId}, ${phoneNumberId}, ${callId}, 'caller_abandoned', 'test_fixture')`;
      const ask = (target: string) => transfers.referInstruction({
        provider: "twilio", providerCallIds: ["CA_refer_child", "CA_refer_parent"], target,
      });
      expect(await ask("<sip:+14155550400@x.sip.twilio.com>")).toBeNull();

      let accept!: (result: ReferResult) => void;
      dialer.referResult = () => new Promise((resolve) => { accept = resolve; });
      const referring = transfers.transfer(authority, request(destination({ verb: "refer" })));
      await expect.poll(async () => (await sql`SELECT state FROM call_transfers WHERE call_id = ${callId}`)[0]?.state).toBe("referring");
      expect(await ask("<sip:+14155550400@x.sip.twilio.com>")).toEqual({ kind: "phone", target: "+14155550400" });
      expect(await ask("tel:+19005550000")).toBeNull();
      expect(await transfers.referInstruction({ provider: "twilio", providerCallIds: ["CA_unknown"], target: "tel:+14155550400" })).toBeNull();

      accept({ kind: "transferred" });
      expect(await referring).toMatchObject({ kind: "referred" });
      expect(await ask("tel:+14155550400")).toBeNull();
      dialer.referResult = async () => ({ kind: "transferred" });
      await executions.finish(authority, { reason: "transferred" });
      await tick();
    });

    it("keeps a settled transfer final and one live transfer per call in the database itself", async () => {
      const { authority } = await liveCall("+14155550406");
      dialer.result = async () => ({ kind: "rejected", sipStatusCode: 486 });
      const failed = await transfers.transfer(authority, request(destination()));
      const id = (failed as { transferId: string }).transferId;
      await expect(sql`UPDATE call_transfers SET state = 'bridged' WHERE id = ${id}`).rejects.toMatchObject({ code: "23514" });
      await expect(sql`UPDATE call_transfers SET target = '+14155550999' WHERE id = ${id}`).rejects.toMatchObject({ code: "23514" });
      await executions.finish(authority, { reason: "participant_left" });
      await tick();
    });
  });

  describe("hanging up the media", () => {
    const releaseOf = async (sessionId: string) =>
      (await sql<Array<Record<string, any>>>`SELECT * FROM runtime_media_releases WHERE runtime_session_id = ${sessionId}`)[0];

    it("deletes an ended call's room, once, so the caller's leg is hung up", async () => {
      const callId = await placeCall("+14155550301");
      const authority = await dispatchedAndClaimed(callId);
      dialer.result = async () => ({ kind: "answered", sipCallId: "SCL_hangup" });
      await dials.dial(authority);
      const room = (await sessionFor(callId))!.provider_room_name as string;

      // Not over yet: nothing is hung up while the call runs.
      expect(await media.release(authority.sessionId)).toBe("not_terminal");
      expect(await releaseOf(authority.sessionId)).toBeUndefined();

      await executions.finish(authority, { reason: "assistant_ended" });
      expect(await media.release(authority.sessionId)).toBe("released");
      expect(rooms.deleted.filter((name) => name === room)).toHaveLength(1);
      expect(await releaseOf(authority.sessionId)).toMatchObject({ state: "released", attempts: 0 });

      // Idempotent, and final.
      expect(await media.release(authority.sessionId)).toBe("released");
      expect(rooms.deleted.filter((name) => name === room)).toHaveLength(1);
      await expect(sql`UPDATE runtime_media_releases SET state = 'pending', released_at = NULL WHERE runtime_session_id = ${authority.sessionId}`)
        .rejects.toMatchObject({ code: "23514" });
      await tick();
    });

    it("retries a release the provider refused, and hangs up a call ended from the dashboard", async () => {
      const callId = await placeCall("+14155550302");
      const authority = await dispatchedAndClaimed(callId);
      dialer.result = async () => ({ kind: "answered", sipCallId: "SCL_dashboard" });
      await dials.dial(authority);
      const room = (await sessionFor(callId))!.provider_room_name as string;

      // Ended by a person while a worker still held it: no worker is going to hang this up.
      await app.get(CallDispatcherService).cancelCall(orgId, callId, { actorType: "user", reason: "test.hangup" });
      rooms.failNextDeleteOf = room;
      const first = await media.sweep(50, 0);
      expect(first.seeded).toBeGreaterThanOrEqual(1);
      expect(await releaseOf(authority.sessionId)).toMatchObject({ state: "pending", attempts: 1, failure_code: "provider_error" });
      expect(rooms.deleted).not.toContain(room);

      await sql`UPDATE runtime_media_releases SET next_attempt_at = clock_timestamp() - interval '1 second'
                 WHERE runtime_session_id = ${authority.sessionId}`;
      await media.sweep(50, 0);
      expect(await releaseOf(authority.sessionId)).toMatchObject({ state: "released", failure_code: null });
      expect(rooms.deleted).toContain(room);
    });
  });

  describe("carrier call facts", () => {
    const factsFor = async (callId: string) =>
      (await sql<Array<Record<string, any>>>`SELECT * FROM call_carrier_facts WHERE call_id = ${callId}`)[0];

    it("seeds an ended outbound call from its dial: the carrier leg's id, or why there is none", async () => {
      const answeredCall = await placeCall("+14155550191");
      const authority = await dispatchedAndClaimed(answeredCall);
      dialer.result = async () => ({ kind: "answered", sipCallId: "SCL_facts" });
      dialer.participant = { kind: "present", callStatus: "active", carrierCallId: "CA_facts_outbound" };
      expect(await dials.dial(authority)).toMatchObject({ kind: "answered" });
      await executions.finish(authority, { reason: "participant_left" });
      await tick();

      const busyCall = await placeCall("+14155550192");
      const busyAuthority = await dispatchedAndClaimed(busyCall);
      dialer.result = async () => ({ kind: "rejected", sipStatusCode: 486 });
      await dials.dial(busyAuthority);
      await executions.finish(busyAuthority, { reason: "customer_busy" });
      await tick();

      const facts = app.get(CarrierCallFactsService);
      const asked: string[] = [];
      facts.factsFactory = () => () => ({
        lookup: async (sid: string) => {
          asked.push(sid);
          return { kind: "found", record: { status: "completed", durationSeconds: 12, answeredBy: null, price: { micros: 9_000, currency: "USD" } } };
        },
      });
      try {
        await facts.sweep(50);
        expect(await factsFor(answeredCall)).toMatchObject({
          direction: "outbound", provider: "twilio", provider_call_id: "CA_facts_outbound", cost_state: "pending",
        });
        expect(await factsFor(busyCall)).toMatchObject({
          direction: "outbound", provider_call_id: null, sip_response_code: 486,
          cost_state: "unavailable", cost_unavailable_reason: "no_carrier_call_id",
        });

        await sql`UPDATE call_carrier_facts SET next_fetch_at = clock_timestamp() - interval '1 second' WHERE call_id = ${answeredCall}`;
        await facts.sweep(50);
        expect(asked).toEqual(["CA_facts_outbound"]);
        expect(await factsFor(answeredCall)).toMatchObject({
          cost_state: "priced", cost_micros: "9000", cost_currency: "USD", duration_seconds: 12, final_status: "completed",
        });
      } finally {
        facts.factsFactory = carrierCallFactsFactory;
        dialer.participant = { kind: "absent" };
      }

      // Reconciliation over the same day: the priced call, the busy one, and the account's usage.
      const reconciliation = app.get(CarrierReconciliationService);
      const categories: string[][] = [];
      reconciliation.usageBinding = () => ({
        voiceCategories: ["trunking-termination"],
        adapter: () => ({
          totals: async (input) => {
            categories.push([...input.categories, input.firstDay, input.lastDay]);
            return { kind: "found", totals: [{ category: "trunking-termination", priceMicros: 9_500, currency: "USD", count: 1, usageMinutes: 1 }] };
          },
        }),
      });
      try {
        const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
        const report = await reconciliation.reconcile({
          from: today, to: new Date(today.getTime() + 86_400_000), orgId, invoice: true,
        });
        expect(report.calls.total).toBe(Object.values(report.calls.byClass).reduce((sum, count) => sum + count, 0));
        expect(report.calls.byClass.not_connected + report.calls.byClass.carrier_unavailable).toBeGreaterThanOrEqual(1);
        expect(report.totals).toContainEqual(expect.objectContaining({ orgId, currency: "USD", pricedCalls: 1, carrierCostMicros: 9_000 }));
        expect(report.invoice).toEqual([expect.objectContaining({
          orgId, provider: "twilio", providerAccountId: accountId, currency: "USD", factsCostMicros: 9_000, pricedCalls: 1,
          status: "compared", carrier: [expect.objectContaining({ category: "trunking-termination", priceMicros: 9_500 })],
        })]);
        const day = today.toISOString().slice(0, 10);
        expect(categories).toEqual([["trunking-termination", day, day]]);
        // Nothing in the report identifies a person.
        expect(JSON.stringify(report)).not.toMatch(/\+1415/);
        await expect(reconciliation.reconcile({ from: new Date(today.getTime() + 1), to: new Date(today.getTime() + 86_400_000), invoice: true }))
          .rejects.toThrow(/whole UTC days/);
      } finally {
        reconciliation.usageBinding = carrierUsageBinding;
      }
    });
  });

  // Last: it leaves the shared binding irreversibly deprovisioning.
  it("keeps a trunk that a live Call still uses", async () => {
    const callId = await placeCall("+14155550171");
    await dispatchedAndClaimed(callId);
    await sql`UPDATE telephony_outbound_trunk_bindings
                 SET deprovision_requested_at = clock_timestamp(), status = 'deprovisioning' WHERE id = ${bindingId}`;
    await expect(sql`
      UPDATE telephony_outbound_trunk_bindings
         SET status = 'deleted', deleted_at = clock_timestamp(), sip_password_ciphertext = NULL,
             sip_password_iv = NULL, sip_password_tag = NULL, sip_password_key_version = NULL
       WHERE id = ${bindingId}`).rejects.toMatchObject({ code: "23503" });
  });
});
