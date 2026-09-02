import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callArtifacts, callRecordingSegments, runtimeSessions } from "../../src/common/db/schema.js";
import { RecordingCoordinatorService } from "../../src/modules/runtime/recording/recording-coordinator.service.js";
import { deriveEffectiveRecordingPlan } from "../../src/modules/runtime/recording/recording-plan.js";
import { RuntimeExecutionService } from "../../src/modules/runtime/runtime-execution.service.js";
import { RuntimeProvisioningService } from "../../src/modules/runtime/runtime-provisioning.service.js";
import { RuntimeToolResolutionService } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import {
  assertLiveExecutionOwner, type RuntimeExecutionAuthority,
} from "../../src/modules/runtime/runtime-execution-fence.js";
import type {
  EnsureRuntimeAgentDispatchInput, EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter,
} from "../../src/modules/runtime/runtime-room-adapter.js";
import type { TransportDispatchInput } from "../../src/modules/calls/call-transport-provider.js";
import { DeterministicRecordingProvider, DeterministicRecordingStorage } from "../helpers/recording-doubles.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Can an execution that no longer owns a Call change what is recorded?
 *
 * Asked at the recording boundary itself rather than through a handoff, because a handoff has
 * too many ways to produce the same observable. 4E.1 gave the session a new path that reaches
 * this boundary, and the question is whether that path can become a route for a worker which
 * has lost its lease to keep mutating artifact state.
 *
 * The assertion deliberately is NOT "the segment eventually stopped". Terminal cleanup stops
 * recording legitimately, so a final-state check would report success for the wrong reason.
 * What matters is whether the stale call caused a transition at all: durable desired state,
 * durable segment state, and the provider's own stop invocations.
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
    return { dispatchId: `AD_fence_${this.dispatches}` };
  }
  async mintParticipant(_input: MintRuntimeParticipantInput) {
    return { participantToken: "signed-token", expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(): Promise<void> {}
  async deleteRoom(): Promise<void> {}
}

describe.sequential("recording ownership fence", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let executions: RuntimeExecutionService;
  let provisioning: RuntimeProvisioningService;
  let cookie: string;
  let orgId: string;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    executions = app.get(RuntimeExecutionService);
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));

    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "recording-fence@example.com", password: PASSWORD, organizationName: "Fence Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;
  }, 180_000);

  afterAll(async () => { await app?.close(); });

  function inject(options: Parameters<NestFastifyApplication["inject"]>[0]) {
    return app.getHttpAdapter().getInstance().inject(options as any);
  }

  /** A live Call recording under a known-good authority, plus the doubles watching it. */
  async function liveRecordingCall(label: string) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: `Fence ${label}` },
    });
    const assistant = json<any>(created);
    const advanced = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/advanced`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: { recordingEnabled: true },
    });
    expect(advanced.statusCode).toBe(200);
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": advanced.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);

    const createdCall = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, assistantId: assistant.id },
    });
    expect(createdCall.statusCode).toBe(201);
    const call = json<any>(createdCall);

    const dispatch: TransportDispatchInput = {
      attemptId: `att_${label}`, callId: call.id, orgId,
      providerIdempotencyKey: `acalys-call-${call.id}`,
      runtime: {
        assistantVersionId: call.resolvedAssistantVersionId,
        assistantVersion: call.resolvedAssistantVersion,
        toolVersions: [],
      } as TransportDispatchInput["runtime"],
    };
    const provisioned = await provisioning.provision(dispatch);
    // A deliberately tiny lease. Ownership cannot be taken from a live attempt -- the schema
    // forbids it -- so the only representable loss is expired-lease recovery, and this is what
    // makes that reachable without waiting on wall-clock time.
    const claim = await executions.claim(provisioned.id, `w-${label}`, `j-${label}`, { leaseMs: 1 });
    // The canonical object the worker shares with heartbeat and finish -- not a twin built
    // for recording, which would prove nothing about the real path.
    const authority: RuntimeExecutionAuthority = {
      sessionId: provisioned.id, attempt: claim.attempt,
      workerId: `w-${label}`, jobId: `j-${label}`, leaseToken: claim.leaseToken,
    };

    const provider = new DeterministicRecordingProvider();
    const storage = new DeterministicRecordingStorage();
    const recording = new RecordingCoordinatorService(db, provider, storage);
    await recording.ensureArtifact({
      orgId, callId: call.id,
      plan: deriveEffectiveRecordingPlan({
        assistantVersionId: claim.admission.assistantVersionId, snapshot: claim.admission.snapshot,
      }),
    });
    await recording.converge({ kind: "execution", ...authority }, {
      orgId, callId: call.id, desiredCapture: true,
    });

    return { callId: call.id as string, sessionId: provisioned.id, authority, recording, provider };
  }

  async function observe(callId: string) {
    const [artifact] = await db.db.select().from(callArtifacts).where(eq(callArtifacts.callId, callId));
    const segments = await db.db.select().from(callRecordingSegments)
      .where(eq(callRecordingSegments.callId, callId));
    return { desiredCapture: artifact?.desiredCapture, segments };
  }

  it("refuses to change recording for an execution whose lease was revoked", async () => {
    const { callId, sessionId, authority, recording, provider } = await liveRecordingCall("revoked");

    // The starting point is a real, running capture -- so a refusal later cannot be confused
    // with nothing having been set up.
    const before = await observe(callId);
    expect(before.desiredCapture).toBe(true);
    expect(before.segments).toHaveLength(1);
    expect(before.segments[0]!.endedAt).toBeNull();
    expect(provider.startCalls).toHaveLength(1);
    expect(provider.stopCalls).toHaveLength(0);

    // Ownership moves the only way the schema permits: the lease lapses and a second worker
    // recovers the session, advancing the attempt and minting a new token. A direct UPDATE of
    // the token is rejected outright -- `live execution ownership is immutable` -- so a probe
    // built that way tests nothing.
    const takeover = await executions.claim(sessionId, "w-takeover", "j-takeover");
    expect(takeover.attempt).toBe(authority.attempt + 1);

    // Independent proof that THIS authority is now stale, using the canonical check itself
    // rather than inferring it from the behaviour under test.
    const [session] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.id, sessionId));
    expect(() => assertLiveExecutionOwner(session as never, authority)).toThrow();

    // The question: can that stale execution still switch recording off?
    const outcome = await recording.converge({ kind: "execution", ...authority }, {
      orgId, callId, desiredCapture: false,
    }).then(() => "resolved" as const).catch(() => "rejected" as const);

    const after = await observe(callId);
    // Three layers, none of which may have moved. Checked instead of the final artifact state
    // because terminal cleanup could stop recording for entirely legitimate reasons.
    expect(provider.stopCalls, "a stale execution reached the provider").toHaveLength(0);
    expect(after.desiredCapture, "a stale execution changed durable desired state").toBe(true);
    expect(after.segments[0]!.endedAt, "a stale execution ended the segment").toBeNull();
    expect(outcome).toBe("rejected");
  });
});
