import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { asc, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callArtifactMessages, callHandoffBoundaries, callRecordingSegments } from "../../src/common/db/schema.js";
import { RecordingCoordinatorService } from "../../src/modules/runtime/recording/recording-coordinator.service.js";
import { deriveEffectiveRecordingPlan } from "../../src/modules/runtime/recording/recording-plan.js";
import { RuntimeExecutionService } from "../../src/modules/runtime/runtime-execution.service.js";
import { RuntimeProvisioningService } from "../../src/modules/runtime/runtime-provisioning.service.js";
import { RuntimeToolResolutionService } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { RuntimeSquadResolutionService } from "../../src/modules/runtime/runtime-squad-resolution.service.js";
import { RuntimeGraphDirectory } from "../../src/modules/runtime/runtime-graph-directory.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";
import type { RuntimeExecutionAuthority } from "../../src/modules/runtime/runtime-execution-fence.js";
import { ContextSnapshotService } from "../../src/modules/runtime/context-history/context-snapshot.service.js";
import { TranscriptCaptureService } from "../../src/modules/runtime/transcript/transcript-capture.service.js";
import { deriveEffectiveTranscriptPlan } from "../../src/modules/runtime/transcript/transcript-plan.js";
import type {
  EnsureRuntimeAgentDispatchInput, EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter,
} from "../../src/modules/runtime/runtime-room-adapter.js";
import type { TransportDispatchInput } from "../../src/modules/calls/call-transport-provider.js";
import { DeterministicRecordingProvider, DeterministicRecordingStorage } from "../helpers/recording-doubles.js";
import { sessionHarness } from "../helpers/runtime-session-harness.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Round 4E — the three artifact producers across a Squad transfer.
 *
 * The invariant: each producer follows the ACTIVE member's own frozen policy, independently of
 * the other two. Vapi documents recording, logging and transcription as pausing and resuming
 * per active Assistant, and the PCI pattern depends on exactly that -- a payment member turns
 * all three off, and the members either side are unaffected.
 *
 * The matrix below is deliberately mismatched, so no producer can pass by reading another
 * producer's flag:
 *
 *   member    recording   transcript   logging
 *   A         on          on           off
 *   B         off         on           on
 *   C         on          off          on
 */

const PASSWORD = "correct-horse-battery-staple";
const OPENING = "I need to pay my bill";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

class FakeRoomAdapter implements RuntimeRoomAdapter {
  readonly provider = "livekit" as const;
  readonly serverUrl = "wss://runtime.test.invalid";
  private dispatches = 0;
  async ensureRoom(_input: EnsureRuntimeRoomInput): Promise<void> {}
  async ensureAgentDispatch(_input: EnsureRuntimeAgentDispatchInput): Promise<{ dispatchId: string }> {
    this.dispatches += 1;
    return { dispatchId: `AD_tr_${this.dispatches}` };
  }
  async mintParticipant(_input: MintRuntimeParticipantInput) {
    return { participantToken: "signed-token", expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(): Promise<void> {}
  async deleteRoom(): Promise<void> {}
}

describe.sequential("Squad artifact-plan transitions", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let executions: RuntimeExecutionService;
  let transcripts: TranscriptCaptureService;
  let squadResolver: RuntimeSquadResolutionService;
  let snapshots: ContextSnapshotService;
  let provisioning: RuntimeProvisioningService;
  let cookie: string;
  let orgId: string;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    executions = app.get(RuntimeExecutionService);
    transcripts = app.get(TranscriptCaptureService);
    squadResolver = app.get(RuntimeSquadResolutionService);
    snapshots = app.get(ContextSnapshotService);
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));

    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "artifact-transitions@example.com", password: PASSWORD, organizationName: "Transitions Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;
  }, 180_000);

  afterAll(async () => { await app?.close(); });

  function inject(options: Parameters<NestFastifyApplication["inject"]>[0]) {
    return app.getHttpAdapter().getInstance().inject(options as any);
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

  /** An Assistant whose three artifact controls are set independently of each other. */
  async function member(name: string, policy: {
    recording: boolean; transcript: boolean; logging: boolean;
  }): Promise<string> {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);

    const advanced = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/advanced`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: {
        recordingEnabled: policy.recording,
        loggingEnabled: policy.logging,
        transcriptPlan: { enabled: policy.transcript, assistantName: name, userName: "Guest" },
      },
    });
    expect(advanced.statusCode).toBe(200);

    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": advanced.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    return assistant.id as string;
  }

  async function mismatchedSquad(label: string): Promise<string> {
    const a = await member(`A ${label}`, { recording: true, transcript: true, logging: false });
    const b = await member(`B ${label}`, { recording: false, transcript: true, logging: true });
    const c = await member(`C ${label}`, { recording: true, transcript: false, logging: true });
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: `Transitions ${label}`,
        entryMemberName: "a",
        members: [
          {
            assistantId: a, memberName: "a",
            handoffTools: [{
              name: "to_b",
              destinations: [{ kind: "member", toMemberName: "b" }],
              contextEngineeringPlan: { historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all" },
            }],
          },
          {
            assistantId: b, memberName: "b",
            handoffTools: [{
              name: "to_c",
              destinations: [{ kind: "member", toMemberName: "c" }],
              contextEngineeringPlan: { historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all" },
            }],
          },
          { assistantId: c, memberName: "c" },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    return json<any>(created).id as string;
  }

  /** Drives A -> B -> C through the REAL session, with recording wired the way the worker does. */
  async function runTransitions(label: string) {
    const squadId = await mismatchedSquad(label);
    const createdCall = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    expect(createdCall.statusCode).toBe(201);
    const call = json<any>(createdCall);

    const provisioned = await provisioning.provision(dispatchInput(call));
    const claim = await executions.claim(provisioned.id, `worker-${label}`, `job-${label}`);
    const authority: RuntimeExecutionAuthority = {
      sessionId: provisioned.id, attempt: claim.attempt,
      workerId: `worker-${label}`, jobId: `job-${label}`, leaseToken: claim.leaseToken,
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
    // The entry member records, so the Call starts with capture desired -- exactly what the
    // worker does once media is live.
    await recording.converge({ kind: "execution", ...authority }, { orgId, callId: call.id, desiredCapture: true });

    const transcriptPlan = deriveEffectiveTranscriptPlan({
      assistantVersionId: claim.admission.assistantVersionId, snapshot: claim.admission.snapshot,
    });
    const artifact = await transcripts.ensureArtifact({ orgId, callId: call.id, plan: transcriptPlan });
    const sink = transcripts.createSink({
      orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: claim.attempt,
    });
    const graph = await squadResolver.resolveAdmittedSquad(orgId, claim.admission.squad!);

    const harness = sessionHarness({
      replies: [
        () => ({ text: "Passing you to payments.", toolCalls: [{ callId: "h1", name: "to_b", arguments: "{}" }] }),
        () => ({ text: "Passing you to confirmation.", toolCalls: [{ callId: "h2", name: "to_c", arguments: "{}" }] }),
        () => ({ text: "All confirmed.", toolCalls: [] }),
      ],
    });
    const session = new RuntimeSession(
      claim.admission, harness.adapters, undefined,
      new RuntimeGraphDirectory(graph, orgId, squadResolver), undefined,
      sink, undefined, claim.attempt, snapshots, authority,
      // The seam the worker will wire: desire restated from each arriving member's own plan.
      {
        converge: async (input) => {
          await recording.converge({ kind: "execution", ...input.authority }, {
            orgId: input.orgId, callId: input.callId, desiredCapture: input.desiredCapture,
          });
        },
      },
    );
    await session.start();
    await harness.say(OPENING);
    const end = session.waitForEnd();
    await session.stop();
    await end;

    return { callId: call.id as string, recording, authority };
  }

  async function segmentsOf(callId: string) {
    return db.db.select().from(callRecordingSegments)
      .where(eq(callRecordingSegments.callId, callId))
      .orderBy(asc(callRecordingSegments.sequence));
  }

  async function messagesOf(callId: string) {
    return db.db.select().from(callArtifactMessages)
      .where(eq(callArtifactMessages.callId, callId))
      .orderBy(asc(callArtifactMessages.sequence));
  }

  it("pauses recording for a member that disabled it, and resumes for the next", async () => {
    // THE 4E invariant, and the one that does not hold yet: recording is derived once from the
    // entry member in the worker, and RuntimeSession never re-evaluates it at a transfer.
    const { callId } = await runTransitions("recording");
    const segments = await segmentsOf(callId);

    // Handoffs are observed through the STRUCTURAL boundaries, not through messages. C has
    // transcript disabled, so its segment leaves no message rows at all -- reading the
    // conversation to decide whether a transfer happened would report two members for a Call
    // that visited three.
    const boundaries = await db.db.select().from(callHandoffBoundaries)
      .where(eq(callHandoffBoundaries.callId, callId))
      .orderBy(asc(callHandoffBoundaries.handoffNumber));
    expect(boundaries.map((row) => [row.fromMemberName, row.toMemberName]))
      .toEqual([["a", "b"], ["b", "c"]]);

    // A records, B does not, C records again: capture stops and starts rather than running
    // straight through the member that switched it off.
    expect(segments.length).toBeGreaterThanOrEqual(2);
    const stopped = segments.filter((segment) => segment.endedAt !== null);
    expect(stopped.length).toBeGreaterThanOrEqual(1);
  });

  it("keeps transcript following its own flag, not recording's", async () => {
    // A and B capture, C does not. If transcript were reading recordingEnabled it would show
    // the opposite shape, because C records and B does not.
    const { callId } = await runTransitions("transcript");
    const rows = await messagesOf(callId);
    const byGeneration = new Map<number, number>();
    for (const row of rows) byGeneration.set(row.handoffGeneration, (byGeneration.get(row.handoffGeneration) ?? 0) + 1);
    expect(byGeneration.get(0) ?? 0).toBeGreaterThan(0);
    expect(byGeneration.get(1) ?? 0).toBeGreaterThan(0);
    expect(byGeneration.get(2) ?? 0).toBe(0);
  });
});
