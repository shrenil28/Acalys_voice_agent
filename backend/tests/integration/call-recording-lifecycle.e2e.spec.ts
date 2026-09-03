import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, asc, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callArtifacts, callRecordingSegments, durableJobs, runtimeSessions } from "../../src/common/db/schema.js";
import type { Principal } from "../../src/common/http/request-context.js";
import type { TransportDispatchInput } from "../../src/modules/calls/call-transport-provider.js";
import { DurableJobService } from "../../src/modules/durable-jobs/durable-job.service.js";
import { RuntimeExecutionService } from "../../src/modules/runtime/runtime-execution.service.js";
import { RuntimeProvisioningService } from "../../src/modules/runtime/runtime-provisioning.service.js";
import { RuntimeToolResolutionService } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import type {
  EnsureRuntimeAgentDispatchInput, EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter,
} from "../../src/modules/runtime/runtime-room-adapter.js";
import {
  RecordingCoordinatorService,
  type RecordingAuthority,
} from "../../src/modules/runtime/recording/recording-coordinator.service.js";
import { RecordingReconciliationService } from "../../src/modules/runtime/recording/recording-reconciliation.service.js";
import { deriveEffectiveRecordingPlan } from "../../src/modules/runtime/recording/recording-plan.js";
import { deriveCallArtifactId } from "../../src/modules/runtime/recording/recording-identity.js";
import { DeterministicRecordingProvider, DeterministicRecordingStorage } from "../helpers/recording-doubles.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * The durable recording lifecycle, against real PostgreSQL.
 *
 * Real schema, real triggers, real advisory locks, real execution leases, the real coordinator
 * and the real durable job engine. The recorder and the storage sink are deterministic doubles
 * that sit BEHIND the production provider boundary -- there is no shortcut into the
 * coordinator, and the double keeps its own external state so that "what the provider has" and
 * "what the database says" can genuinely disagree.
 *
 * This is NOT proof that LiveKit Egress records anything. No production storage sink exists,
 * so live Egress remains UNVERIFIED. See docs/SQUAD_PARITY_LEDGER.md.
 */

const PASSWORD = "correct-horse-battery-staple";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

class FakeRoomAdapter implements RuntimeRoomAdapter {
  readonly provider = "livekit" as const;
  readonly serverUrl = "wss://runtime.test.invalid";
  private dispatches = 0;
  async ensureRoom(_input: EnsureRuntimeRoomInput): Promise<void> {}
  async ensureAgentDispatch(_input: EnsureRuntimeAgentDispatchInput): Promise<{ dispatchId: string }> {
    this.dispatches += 1;
    return { dispatchId: `AD_rec_${this.dispatches}` };
  }
  async mintParticipant(_input: MintRuntimeParticipantInput) {
    return { participantToken: "signed-token", expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(): Promise<void> {}
  async deleteRoom(): Promise<void> {}
}

describe.sequential("durable Call recording lifecycle", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let executions: RuntimeExecutionService;
  let provisioning: RuntimeProvisioningService;
  let jobs: DurableJobService;
  let cookie = "";
  let orgId = "";
  let principal: Principal;

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    executions = app.get(RuntimeExecutionService);
    jobs = app.get(DurableJobService);
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));

    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "recording-owner@example.com", password: PASSWORD, organizationName: "Recording Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    const body = json<any>(signup);
    orgId = body.organization.id;
    principal = {
      authType: "session", actorId: body.user.id, userId: body.user.id,
      sessionId: "test-session", orgId, role: "owner", scopes: ["*"],
    };
  });

  afterAll(async () => { await app?.close(); });

  /** A published Assistant whose admitted recording policy is exactly what the test needs. */
  async function publishedAssistant(name: string, recordingEnabled: boolean): Promise<string> {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);
    let etag = created.headers.etag as string;

    const advanced = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/advanced`,
      headers: { cookie, "if-match": etag }, payload: { recordingEnabled },
    });
    expect(advanced.statusCode).toBe(200);
    etag = advanced.headers.etag as string;

    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": etag }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    return assistant.id as string;
  }

  function dispatchInput(call: any): TransportDispatchInput {
    return {
      attemptId: "cda_01hzy3y5qw7kc7m0vp8eyz2g2a",
      callId: call.id,
      orgId,
      providerIdempotencyKey: `acalys-call-${call.id}`,
      runtime: {
        assistantVersionId: call.resolvedAssistantVersionId,
        assistantVersion: call.resolvedAssistantVersion,
        toolVersions: [],
      },
    };
  }

  /**
   * A Call carried all the way to a live, leased execution -- the state a media worker is in
   * when it starts recording.
   */
  async function liveCall(assistantId: string, workerId: string) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, assistantId },
    });
    expect(created.statusCode).toBe(201);
    const call = json<any>(created);
    const session = await provisioning.provision(dispatchInput(call));
    const claim = await executions.claim(session.id, workerId, `job-${workerId}`);
    const authority: RecordingAuthority = {
      kind: "execution",
      sessionId: session.id,
      attempt: claim.attempt,
      workerId,
      jobId: `job-${workerId}`,
      leaseToken: claim.leaseToken,
    };
    return { call, session, claim, authority };
  }

  function coordinator(provider: DeterministicRecordingProvider, storage: DeterministicRecordingStorage) {
    return new RecordingCoordinatorService(db, provider, storage);
  }

  async function establish(
    recording: RecordingCoordinatorService,
    claim: { admission: { orgId: string; callId: string; assistantVersionId: string; snapshot: any } },
  ) {
    return recording.ensureArtifact({
      orgId: claim.admission.orgId,
      callId: claim.admission.callId,
      plan: deriveEffectiveRecordingPlan({
        assistantVersionId: claim.admission.assistantVersionId,
        snapshot: claim.admission.snapshot,
      }),
    });
  }

  async function segmentsOf(callId: string) {
    return db.db.select().from(callRecordingSegments)
      .where(eq(callRecordingSegments.callId, callId))
      .orderBy(asc(callRecordingSegments.sequence));
  }

  async function artifactOf(callId: string) {
    const [artifact] = await db.db.select().from(callArtifacts).where(eq(callArtifacts.callId, callId));
    return artifact!;
  }

  /**
   * The driver wraps a database error in a generic "Failed query" Error, so asserting on the
   * message alone would silently pass for the wrong failure. Walk the cause chain instead.
   */
  async function failureMessage(operation: Promise<unknown>): Promise<string> {
    try {
      await operation;
    } catch (error) {
      const parts: string[] = [];
      let current: unknown = error;
      while (current) {
        if (current instanceof Error) parts.push(current.message);
        else if (typeof current === "object" && "message" in current) parts.push(String((current as any).message));
        current = (current as any)?.cause;
      }
      return parts.join(" | ");
    }
    throw new Error("The operation was expected to fail but it succeeded.");
  }

  /** Simulate the passage of time by ageing a row, so the settling window can be crossed. */
  async function ageSegment(segmentId: string, seconds: number) {
    await db.db.execute(sql`
      UPDATE call_recording_segments
      SET updated_at = updated_at - ${`${seconds} seconds`}::interval
      WHERE id = ${segmentId}
    `);
  }

  it("starts no recording at all when the admitted policy did not ask for one", async () => {
    const assistantId = await publishedAssistant("Recording off", false);
    const { call, claim, authority } = await liveCall(assistantId, "worker-off");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);

    const artifact = await establish(recording, claim);
    expect(artifact.desiredCapture).toBe(false);

    const converged = await recording.converge(authority, { orgId, callId: call.id });
    expect(converged.settled).toBe(true);
    expect(converged.action).toBe("none");

    // The point of the assertion: nothing external, and nothing allocated. A Call admitted
    // without recording must not touch the recorder at all.
    expect(provider.startCalls).toHaveLength(0);
    expect(provider.operationCount()).toBe(0);
    expect(storage.allocations).toHaveLength(0);
    expect(await segmentsOf(call.id)).toHaveLength(0);

    const finalized = await recording.finalizeCall(authority, { orgId, callId: call.id });
    expect(finalized.artifactState).toBe("finalized");
  });

  it("brings exactly one segment to ACTIVE and converges it to FINALIZED when the Call ends", async () => {
    const assistantId = await publishedAssistant("Recording on", true);
    const { call, claim, authority } = await liveCall(assistantId, "worker-happy");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);

    const artifact = await establish(recording, claim);
    expect(artifact.desiredCapture).toBe(true);

    const started = await recording.converge(authority, { orgId, callId: call.id });
    expect(started.settled).toBe(true);
    expect(started.segmentState).toBe("active");
    expect(started.artifactState).toBe("recording");

    const live = await segmentsOf(call.id);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ sequence: 1, state: "active", adopted: false, startAttempts: 1 });
    expect(live[0]!.providerOperationId).toBe("EG_1");
    // The server-generated key carries the segment identity; that is what reconciliation and
    // the storage layout both depend on.
    expect((live[0]!.storageTarget as any).objectKey).toContain(live[0]!.id);
    expect(provider.operationCount()).toBe(1);

    const finalized = await recording.finalizeCall(authority, { orgId, callId: call.id });
    expect(finalized.artifactState).toBe("finalized");

    const closed = await segmentsOf(call.id);
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ state: "finalized", stopAttempts: 1 });
    expect(closed[0]!.endedAt).not.toBeNull();
    expect(closed[0]!.durationMs).toBe(5_000);
    expect(provider.stopCalls).toHaveLength(1);
    expect(await artifactOf(call.id)).toMatchObject({ state: "finalized", desiredCapture: true });
  });

  it("adopts the external operation a crashed worker left behind instead of starting a second", async () => {
    const assistantId = await publishedAssistant("Recording adopt", true);
    const { call, claim, authority } = await liveCall(assistantId, "worker-crash-start");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);
    await establish(recording, claim);

    // The recorder takes the request and the response is lost -- the crash window. The durable
    // row is left in `starting`, with no provider identity to stop.
    provider.crashAfterStart = true;
    const lost = await recording.convergeOnce(authority, { orgId, callId: call.id });
    expect(lost.action).toBe("planned");
    const afterPlan = await recording.convergeOnce(authority, { orgId, callId: call.id });
    expect(afterPlan.action).toBe("deferred");

    const stranded = await segmentsOf(call.id);
    expect(stranded[0]).toMatchObject({ state: "starting", providerOperationId: null });
    expect(stranded[0]!.failureCode).toBe("recording_start_failed");
    // The external world moved on without us. That disagreement is the whole test.
    expect(provider.operationCount()).toBe(1);

    // Restart: a fresh coordinator with no memory of the in-flight request.
    const restarted = coordinator(provider, storage);
    const adopted = await restarted.converge(authority, { orgId, callId: call.id });
    expect(adopted.settled).toBe(true);
    expect(adopted.action).toBe("adopted");

    const bound = await segmentsOf(call.id);
    expect(bound).toHaveLength(1);
    expect(bound[0]).toMatchObject({ state: "active", adopted: true, sequence: 1 });
    expect(bound[0]!.providerOperationId).toBe("EG_1");
    // The assertion that matters: recovery did NOT start a second recording.
    expect(provider.startCalls).toHaveLength(1);
    expect(provider.operationCount()).toBe(1);
  });

  it("converges a stop whose acknowledgement was lost without a second logical stop effect", async () => {
    const assistantId = await publishedAssistant("Recording stop crash", true);
    const { call, claim, authority } = await liveCall(assistantId, "worker-crash-stop");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);
    await establish(recording, claim);
    await recording.converge(authority, { orgId, callId: call.id });

    // The recorder stops, and the acknowledgement is lost.
    provider.crashAfterStop = true;
    const lost = await recording.convergeOnce(authority, { orgId, callId: call.id, desiredCapture: false });
    expect(lost.action).toBe("deferred");
    const stranded = await segmentsOf(call.id);
    expect(stranded[0]).toMatchObject({ state: "stopping" });
    expect(stranded[0]!.failureCode).toBe("recording_stop_failed");

    const restarted = coordinator(provider, storage);
    const settled = await restarted.finalizeCall(authority, { orgId, callId: call.id });
    expect(settled.artifactState).toBe("finalized");

    const closed = await segmentsOf(call.id);
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ state: "finalized" });
    // Recovery observed the stop had already taken effect rather than issuing another one.
    expect(provider.stopCalls).toHaveLength(1);
  });

  it("gives authority to the fenced owner alone when two workers race", async () => {
    const assistantId = await publishedAssistant("Recording race", true);
    const { call, claim, authority, session } = await liveCall(assistantId, "worker-race-one");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);
    await establish(recording, claim);
    await recording.converge(authority, { orgId, callId: call.id });

    // A second worker that never legitimately claimed this session, presenting the owner's
    // own lease token. Identity is checked as well as the token, so it is refused.
    await expect(recording.converge(
      { ...authority, workerId: "worker-race-two", jobId: "job-worker-race-two" },
      { orgId, callId: call.id, desiredCapture: false },
    )).rejects.toMatchObject({ code: "RUNTIME_EXECUTION_LEASE_STALE" });

    // The right identity with the wrong token is refused too.
    await expect(recording.converge(
      { ...authority, leaseToken: "A".repeat(43) },
      { orgId, callId: call.id, desiredCapture: false },
    )).rejects.toMatchObject({ code: "RUNTIME_EXECUTION_LEASE_STALE" });

    // And the reconciler is refused outright while a live worker owns the Call: the worker
    // may be mid-flight on the very operation the reconciler would repeat.
    await expect(recording.converge(
      { kind: "reconciler", workerId: "reconciler-1", jobId: "job-reconcile" },
      { orgId, callId: call.id },
    )).rejects.toMatchObject({ code: "RECORDING_EXECUTION_LEASE_LIVE" });

    // The true owner still has authority, and nothing was duplicated in the meantime.
    const finalized = await recording.finalizeCall(authority, { orgId, callId: call.id });
    expect(finalized.artifactState).toBe("finalized");
    expect(provider.startCalls).toHaveLength(1);
    expect(provider.operationCount()).toBe(1);
    expect(session.id).toBeTruthy();
  });

  it("moves authority to the worker that legitimately took the expired lease", async () => {
    const assistantId = await publishedAssistant("Recording takeover", true);
    const created = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, assistantId },
    });
    const call = json<any>(created);
    const session = await provisioning.provision(dispatchInput(call));

    // The first worker's lease expires without it ever terminalizing -- a crashed worker.
    const first = await executions.claim(session.id, "worker-takeover-one", "job-one", { leaseMs: 10 });
    const firstAuthority: RecordingAuthority = {
      kind: "execution", sessionId: session.id, attempt: first.attempt,
      workerId: "worker-takeover-one", jobId: "job-one", leaseToken: first.leaseToken,
    };
    await new Promise<void>((resolve) => { setTimeout(resolve, 40); });

    const second = await executions.claim(session.id, "worker-takeover-two", "job-two");
    const secondAuthority: RecordingAuthority = {
      kind: "execution", sessionId: session.id, attempt: second.attempt,
      workerId: "worker-takeover-two", jobId: "job-two", leaseToken: second.leaseToken,
    };

    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);
    await establish(recording, first);

    // The displaced worker is refused even though nothing about its authority object changed.
    await expect(recording.converge(firstAuthority, { orgId, callId: call.id }))
      .rejects.toMatchObject({ code: "RUNTIME_EXECUTION_LEASE_STALE" });
    expect(provider.startCalls).toHaveLength(0);

    const started = await recording.converge(secondAuthority, { orgId, callId: call.id });
    expect(started.segmentState).toBe("active");
    const [segment] = await segmentsOf(call.id);
    expect(segment).toMatchObject({ ownerWorkerId: "worker-takeover-two", ownerExecutionAttempt: 2 });

    await recording.finalizeCall(secondAuthority, { orgId, callId: call.id });
  });

  it("keeps the admitted recording policy when the Assistant is edited mid-Call", async () => {
    const assistantId = await publishedAssistant("Recording frozen", true);
    const { call, claim, authority } = await liveCall(assistantId, "worker-frozen");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);
    await establish(recording, claim);
    await recording.converge(authority, { orgId, callId: call.id });

    // Turn recording off on the live Assistant and publish it, mid-Call.
    const current = await inject({
      method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie },
    });
    const patched = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}/advanced`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: { recordingEnabled: false },
    });
    expect(patched.statusCode).toBe(200);
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie, "if-match": patched.headers.etag as string }, payload: {},
    });

    // The live Call is unaffected: the artifact was frozen at admission.
    const after = await recording.converge(authority, { orgId, callId: call.id });
    expect(after.desiredCapture).toBe(true);
    expect(after.segmentState).toBe("active");
    expect(await artifactOf(call.id)).toMatchObject({ desiredCapture: true, state: "recording" });

    // And the frozen policy cannot be rewritten, even through direct SQL.
    expect(await failureMessage(db.db.update(callArtifacts)
      .set({ desiredCapture: false })
      .where(eq(callArtifacts.callId, call.id)))).toMatch(/admitted recording policy .* is immutable/i);

    await recording.finalizeCall(authority, { orgId, callId: call.id });
  });

  it("refuses impossible durable states rather than acting on them", async () => {
    const assistantId = await publishedAssistant("Recording invariants", true);
    const { call, claim, authority } = await liveCall(assistantId, "worker-invariants");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);
    const artifact = await establish(recording, claim);
    await recording.converge(authority, { orgId, callId: call.id });
    const [segment] = await segmentsOf(call.id);

    // A second open segment beneath the same artifact -- the duplicate-recording failure mode.
    expect(await failureMessage(db.db.insert(callRecordingSegments).values({
      id: "crseg_00000000000000000000000002",
      orgId, callId: call.id, artifactId: artifact.artifactId, sequence: 2,
      operationKey: "acalys-rec-00000000000000000000000002",
      provider: "deterministic",
    }))).toMatch(/call_recording_segments_single_open_uidx/);

    // A backwards transition, which is how a stale reconciler would erase the fact that the
    // provider was already contacted.
    expect(await failureMessage(db.db.update(callRecordingSegments)
      .set({ state: "planned" })
      .where(eq(callRecordingSegments.id, segment!.id))))
      .toMatch(/Illegal recording segment transition active -> planned/);

    // An identity rewrite, which would break the determinism reconciliation depends on.
    expect(await failureMessage(db.db.update(callRecordingSegments)
      .set({ operationKey: "acalys-rec-99999999999999999999999999" })
      .where(eq(callRecordingSegments.id, segment!.id))))
      .toMatch(/recording segment identity is immutable/i);

    // Repointing a durable provider identity, which would let a later stop hit a different
    // live recorder.
    expect(await failureMessage(db.db.update(callRecordingSegments)
      .set({ providerOperationId: "EG_999" })
      .where(eq(callRecordingSegments.id, segment!.id))))
      .toMatch(/cannot be repointed/);

    // Two independent guards stop an artifact being finalized above a live segment, and each
    // catches a different route to it.

    // The transition table refuses the direct jump from `recording`.
    expect(await failureMessage(db.db.update(callArtifacts)
      .set({ state: "finalized", finalizedAt: new Date() })
      .where(eq(callArtifacts.id, artifact.artifactId))))
      .toMatch(/Illegal Call artifact transition recording -> finalized/);

    // And the DEFERRED guard refuses the legal-looking route through `finalizing`. It is a
    // promise about what may be COMMITTED rather than what may be written, so it is exercised
    // inside an explicit transaction -- which is also how the coordinator reaches it, closing
    // the last segment and the artifact together.
    expect(await failureMessage(db.client.begin(async (tx) => {
      await tx`UPDATE call_artifacts SET state = 'finalizing' WHERE id = ${artifact.artifactId}`;
      await tx`UPDATE call_artifacts SET state = 'finalized', finalized_at = now() WHERE id = ${artifact.artifactId}`;
    }))).toMatch(/cannot reach finalized while a recording segment is still open/);

    await recording.finalizeCall(authority, { orgId, callId: call.id });
  });

  it("waits out the settling window before believing the recorder has nothing", async () => {
    const assistantId = await publishedAssistant("Recording settling", true);
    const { call, claim, authority } = await liveCall(assistantId, "worker-settling");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);
    await establish(recording, claim);

    // The request never reached the recorder at all.
    provider.failStartBeforeEffect = new Error("connection reset");
    await recording.convergeOnce(authority, { orgId, callId: call.id });
    await recording.convergeOnce(authority, { orgId, callId: call.id });
    const [stranded] = await segmentsOf(call.id);
    expect(stranded).toMatchObject({ state: "starting" });

    // Too early to trust `absent`: the coordinator defers rather than starting a duplicate.
    const early = await recording.convergeOnce(authority, { orgId, callId: call.id });
    expect(early.action).toBe("deferred");
    expect(early.detail).toBe("provider_start_not_yet_settled");
    expect(provider.startCalls).toHaveLength(1);

    // After the window, `absent` is a definite answer: fail this segment and plan a fresh one.
    await ageSegment(stranded!.id, 60);
    const decided = await recording.convergeOnce(authority, { orgId, callId: call.id });
    expect(decided.action).toBe("failed");

    const settled = await recording.converge(authority, { orgId, callId: call.id });
    expect(settled.settled).toBe(true);
    const all = await segmentsOf(call.id);
    expect(all.map((row) => [row.sequence, row.state])).toEqual([[1, "failed"], [2, "active"]]);

    await recording.finalizeCall(authority, { orgId, callId: call.id });
  });

  it("reports an artifact as failed when recording was asked for but never produced", async () => {
    const assistantId = await publishedAssistant("Recording never", true);
    const { call, claim, authority } = await liveCall(assistantId, "worker-never");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);
    await establish(recording, claim);

    // No storage sink at all, so no segment can ever be started. Each parked segment is aged
    // past the settling window so the coordinator can reach a definite answer about it.
    storage.failAllAllocations = new Error("no storage sink configured");
    let result: { detail?: string } = {};
    for (let pass = 0; pass < 30; pass += 1) {
      result = await recording.convergeOnce(authority, { orgId, callId: call.id });
      if (result.detail === "recording_segment_failure_budget_exhausted") break;
      const open = (await segmentsOf(call.id)).find((row) => row.state === "starting");
      if (open) await ageSegment(open.id, 60);
    }

    // The budget stops the coordinator replacing a segment forever against a broken recorder.
    expect(result.detail).toBe("recording_segment_failure_budget_exhausted");
    const attempts = await segmentsOf(call.id);
    expect(attempts).toHaveLength(3);
    expect(attempts.every((row) => row.state === "failed")).toBe(true);

    const closed = await recording.finalizeCall(authority, { orgId, callId: call.id });
    // Not "finalized with zero recordings": a Call that was supposed to be recorded and was
    // not is a failure, and saying otherwise would hide it behind a success.
    expect(closed.artifactState).toBe("failed");
    expect(await artifactOf(call.id)).toMatchObject({
      state: "failed",
      failureCode: "recording_produced_no_usable_segment",
    });
    expect(provider.operationCount()).toBe(0);
  });

  it("recovers a Call whose worker never came back, through the durable job engine", async () => {
    const assistantId = await publishedAssistant("Recording reconcile", true);
    const { call, claim, authority, session } = await liveCall(assistantId, "worker-gone");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);
    const reconciliation = new RecordingReconciliationService(db, jobs, recording);

    await establish(recording, claim);
    await reconciliation.arm(orgId, call.id, { delayMs: 0 });
    await recording.converge(authority, { orgId, callId: call.id });

    // A live worker owns the Call, so the reconciler re-arms instead of interfering.
    const deferred = await reconciliation.runOnce("reconciler-1");
    expect(deferred).toMatchObject({ kind: "rearmed", reason: "live_worker" });

    // The worker terminalizes the execution but never converges recording -- what happens when
    // the coordinator throws inside the worker's finally block. Done through the real service,
    // so the session's own invariants stay intact.
    await executions.finish(
      { sessionId: session.id, attempt: claim.attempt, workerId: "worker-gone", jobId: "job-worker-gone", leaseToken: claim.leaseToken },
      { reason: "participant_left" },
    );

    // The re-armed job is scheduled ahead; bring it forward rather than waiting.
    await db.db.update(durableJobs)
      .set({ nextEligibleAt: new Date(Date.now() - 1_000) })
      .where(and(
        eq(durableJobs.orgId, orgId),
        eq(durableJobs.kind, "call.recording.reconcile"),
        eq(durableJobs.state, "pending"),
      ));

    const recovered = await reconciliation.runOnce("reconciler-1");
    expect(recovered).toMatchObject({ kind: "converged", settled: true });

    const closed = await segmentsOf(call.id);
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ state: "finalized", ownerWorkerId: "reconciler-1" });
    expect(await artifactOf(call.id)).toMatchObject({ state: "finalized" });
    // The recorder was stopped exactly once, by the reconciler, on behalf of the dead worker.
    expect(provider.stopCalls).toHaveLength(1);
    expect(provider.operationCount()).toBe(1);
  });

  it("bounds and records a reconciliation that cannot succeed", async () => {
    const assistantId = await publishedAssistant("Recording deadletter", true);
    const { call, claim, authority, session } = await liveCall(assistantId, "worker-deadletter");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);
    const reconciliation = new RecordingReconciliationService(db, jobs, recording);

    await establish(recording, claim);
    await recording.converge(authority, { orgId, callId: call.id });
    await executions.finish(
      { sessionId: session.id, attempt: claim.attempt, workerId: "worker-deadletter", jobId: "job-worker-deadletter", leaseToken: claim.leaseToken },
      { reason: "participant_left" },
    );

    const { jobId } = await reconciliation.arm(orgId, call.id, { delayMs: 0 });
    // The recorder is permanently unreachable, so convergence cannot complete.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      provider.failDescribe = new Error("recorder unreachable");
      provider.failStopBeforeEffect = new Error("recorder unreachable");
      await reconciliation.runOnce("reconciler-dl");
      await db.db.update(durableJobs)
        .set({ nextEligibleAt: new Date(Date.now() - 1_000) })
        .where(and(eq(durableJobs.id, jobId), eq(durableJobs.state, "retry_wait")));
    }

    const [job] = await db.db.select().from(durableJobs).where(eq(durableJobs.id, jobId));
    // Bounded and observable: the failure is a durable row an operator can read, not a silent
    // loop and not an unbounded retry.
    expect(job!.state).toBe("dead_letter");
    expect(job!.attempts).toBe(job!.maxAttempts);
    expect(job!.lastErrorCode).toBe("recording_not_converged");
    /**
     * The segment reaches `abandoned`, not `stopping`.
     *
     * It used to be left open here, which read as "still unresolved" -- but nothing was ever
     * going to resolve it once the job dead-lettered. `abandoned` is the honest terminal state:
     * its outcome is genuinely unknown, as distinct from `failed` (it did not work) and
     * `finalized` (it did). Migration 0040 also requires it: no terminal artifact may sit above
     * an unresolved segment.
     */
    const stranded = await segmentsOf(call.id);
    expect(stranded[0]!.state).toBe("abandoned");
    expect(stranded[0]!.failureCode).toBe("recording_reconciliation_exhausted");

    /**
     * The artifact must be TERMINAL now, and terminal-as-failed rather than finalized.
     *
     * `arm()` runs once per Call and a dead-lettered job is never re-claimed, so at this point
     * no durable actor remains that could ever converge this artifact. Leaving it `pending`
     * would make it immortally pending -- an assertion that something is still coming, which is
     * false, and which every later reader (operator, export, billing) would believe.
     *
     * Not `finalized`: no usable recording exists and none is being claimed. The open segment
     * above is left exactly as it is, as the evidence of what was unresolved.
     */
    const abandoned = await artifactOf(call.id);
    expect(abandoned).toMatchObject({
      state: "failed",
      failureCode: "recording_reconciliation_exhausted",
    });
    expect(abandoned!.finalizedAt).not.toBeNull();
  });

  it("does not abandon an artifact whose Call a live worker still owns", async () => {
    /**
     * The other exhaustion path, and the boundary of this fix.
     *
     * The re-arm budget dead-letters IMMEDIATELY (`retryable: false`), so the safety net is gone
     * after a single run. But it is exhausted precisely BECAUSE a live worker kept holding the
     * Call -- and a live worker IS a durable actor. `pending` is still telling the truth here,
     * so the reconciler's fence refuses the abandonment and the artifact is left alone.
     *
     * Getting this backwards would be the worse defect: declaring a Call's recording failed
     * while the worker that owns it is still recording.
     */
    const assistantId = await publishedAssistant("Recording rearm budget", true);
    const { call, claim, authority } = await liveCall(assistantId, "worker-rearm");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);
    const reconciliation = new RecordingReconciliationService(db, jobs, recording);

    await establish(recording, claim);
    await recording.converge(authority, { orgId, callId: call.id });
    expect(await artifactOf(call.id)).toMatchObject({ state: "recording" });

    // Enqueued already at the budget, so the very next claim exhausts it.
    const { jobId } = await jobs.enqueue(orgId, "call.recording.reconcile", { callId: call.id, rearm: 480 }, {
      availableAt: new Date(Date.now() - 1_000),
      maxAttempts: 5,
    });
    const exhausted = await reconciliation.runOnce("reconciler-rearm");
    expect(exhausted).toMatchObject({ kind: "exhausted" });

    const [job] = await db.db.select().from(durableJobs).where(eq(durableJobs.id, jobId));
    expect(job!.state).toBe("dead_letter");
    expect(job!.lastErrorCode).toBe("recording_reconcile_rearm_budget_exhausted");

    // Untouched: the live worker is still an actor, so the artifact must not be written off.
    expect(await artifactOf(call.id)).toMatchObject({ state: "recording", failureCode: null });
    expect((await segmentsOf(call.id))[0]!.state).toBe("active");
  });

  it("leaves the artifact alone while a retry is still scheduled", async () => {
    /**
     * The inverse, and the one that keeps the fix honest: a `retry_wait` job still HAS a durable
     * actor behind it. Marking the artifact failed here would be the worse error -- declaring
     * defeat while the retry that would have succeeded is still scheduled.
     */
    const assistantId = await publishedAssistant("Recording retry wait", true);
    const { call, claim, authority, session } = await liveCall(assistantId, "worker-retrywait");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);
    const reconciliation = new RecordingReconciliationService(db, jobs, recording);

    await establish(recording, claim);
    await recording.converge(authority, { orgId, callId: call.id });
    await executions.finish(
      { sessionId: session.id, attempt: claim.attempt, workerId: "worker-retrywait", jobId: "job-worker-retrywait", leaseToken: claim.leaseToken },
      { reason: "participant_left" },
    );

    const { jobId } = await reconciliation.arm(orgId, call.id, { delayMs: 0 });
    provider.failDescribe = new Error("recorder unreachable");
    provider.failStopBeforeEffect = new Error("recorder unreachable");
    await reconciliation.runOnce("reconciler-retrywait");

    const [job] = await db.db.select().from(durableJobs).where(eq(durableJobs.id, jobId));
    // Non-vacuity: this really is the retryable branch, not an early dead-letter.
    expect(job!.state).toBe("retry_wait");
    expect(job!.attempts).toBeLessThan(job!.maxAttempts);
    // So the artifact stays non-terminal, because something IS still coming for it.
    expect(await artifactOf(call.id)).not.toMatchObject({ state: "failed" });
  });

  it("derives the artifact identity so a restarted worker finds it instead of duplicating it", async () => {
    const assistantId = await publishedAssistant("Recording identity", true);
    const { call, claim, authority } = await liveCall(assistantId, "worker-identity");
    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = coordinator(provider, storage);

    const first = await establish(recording, claim);
    const second = await establish(coordinator(provider, storage), claim);

    expect(first.artifactId).toBe(deriveCallArtifactId({ orgId, callId: call.id, kind: "recording" }));
    expect(second.artifactId).toBe(first.artifactId);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(await db.db.select().from(callArtifacts).where(eq(callArtifacts.callId, call.id))).toHaveLength(1);

    await recording.finalizeCall(authority, { orgId, callId: call.id });
  });
});
