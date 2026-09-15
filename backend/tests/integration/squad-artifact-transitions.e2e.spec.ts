import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { asc, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  callArtifactLogEvents, callArtifactMessages, callArtifacts, callHandoffBoundaries,
  callRecordingSegments, callRuntimeArrivals,
} from "../../src/common/db/schema.js";
import type { RecordingConvergenceResult } from "../../src/modules/runtime/recording/recording-coordinator.service.js";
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
import { RecordingRestatementService } from "../../src/modules/runtime/recording/recording-restatement.service.js";
import { CanonicalActiveMemberService } from "../../src/modules/runtime/effective-member/canonical-active-member.service.js";
import { DynamicUniverseFreezeService } from "../../src/modules/runtime/arrivals/dynamic-universe-freeze.service.js";
import { ArrivalFreezeService } from "../../src/modules/runtime/arrivals/arrival-freeze.service.js";
import { LogCaptureService } from "../../src/modules/runtime/logging/log-capture.service.js";
import { deriveEffectiveLoggingPlan } from "../../src/modules/runtime/logging/log-plan.js";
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
  let logs: LogCaptureService;
  let arrivals: ArrivalFreezeService;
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
    logs = app.get(LogCaptureService);
    arrivals = app.get(ArrivalFreezeService);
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
    const logArtifact = await logs.ensureArtifact({
      orgId, callId: call.id,
      plan: deriveEffectiveLoggingPlan({
        assistantVersionId: claim.admission.assistantVersionId, snapshot: claim.admission.snapshot,
      }),
    });
    let live: RuntimeSession | undefined;
    // The gate reads the CURRENT member at append time, exactly as the worker wires it.
    const artifactLogger = logs.createLogger(
      { orgId, callId: call.id, artifactId: logArtifact.artifactId, executionAttempt: claim.attempt },
      () => live?.loggingEnabled() ?? false,
    );
    const session = new RuntimeSession(
      claim.admission, harness.adapters, undefined,
      new RuntimeGraphDirectory(graph, orgId, squadResolver), undefined,
      sink, artifactLogger, claim.attempt, snapshots, authority,
      // The seam the worker will wire: desire restated from each arriving member's own plan.
      {
        // The consumer derives its own policy from the canonical active member. The test
        // supplies the deterministic coordinator, not a second derivation.
        restate: (input) => new RecordingRestatementService(
          app.get(CanonicalActiveMemberService), recording,
        ).restate(input.authority, {
          orgId: input.orgId, callId: input.callId,
          entry: {
            memberName: claim.admission.squad?.entryMemberName ?? "",
            snapshot: claim.admission.snapshot,
            assistantVersionId: claim.admission.assistantVersionId,
          },
        }),
      },
      // Arrival truth, frozen before each transfer. Wired here so the structural boundary can
      // reference the EXACT arrival that authorized it.
      {
        findFrozen: (lookup) => arrivals.findFrozen(lookup).then((arrival) => {
          if (!arrival) return null;
          const inputs = arrival.frozenInputs as {
            resolvedMemberName?: string; resolvedSquadNodeKey?: string | null;
            squadOverrides?: Record<string, unknown>; assistantOverrides?: Record<string, unknown>;
          };
          return {
            id: arrival.id,
            resolvedMemberName: inputs.resolvedMemberName ?? null,
            resolvedSquadNodeKey: inputs.resolvedSquadNodeKey ?? null,
            squadOverrides: inputs.squadOverrides ?? {},
            assistantOverrides: inputs.assistantOverrides ?? {},
          };
        }),
        freeze: (input) => arrivals.freeze(input.authority, {
          orgId: input.orgId, callId: input.callId,
          sourceHandoffGeneration: input.sourceHandoffGeneration,
          toolCallId: input.toolCallId, origin: input.origin,
          destinationKind: input.destinationKind, sourceMemberName: input.sourceMemberName,
          frozenInputs: input.frozenInputs,
        }),
      },
      {
        resolve: (input) => app.get(CanonicalActiveMemberService).resolveActive({
          orgId: input.orgId, callId: input.callId,
          entry: {
            memberName: claim.admission.squad?.entryMemberName ?? "",
            snapshot: claim.admission.snapshot,
            assistantVersionId: claim.admission.assistantVersionId,
          },
        }),
      },
    );
    live = session;
    await session.start();
    await harness.say(OPENING);
    const end = session.waitForEnd();
    await session.stop();
    await end;

    return { callId: call.id as string, recording, authority };
  }


  /** A two-member Squad whose recording flags are set independently of the other producers. */
  async function twoMemberSquad(
    label: string,
    recording: { first: boolean; second: boolean },
    options: { rejectAlways?: boolean; returnTool?: boolean } = {},
  ) {
    const one = await member(`One ${label}`, { recording: recording.first, transcript: true, logging: true });
    const two = await member(`Two ${label}`, { recording: recording.second, transcript: true, logging: true });
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: `Pair ${label}`,
        entryMemberName: "one",
        members: [
          {
            assistantId: one, memberName: "one",
            handoffTools: [{
              name: "to_two",
              destinations: [{ kind: "member", toMemberName: "two" }],
              contextEngineeringPlan: { historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all" },
              ...(options.rejectAlways
                ? {
                    rejectionPlan: {
                      mode: "on-condition",
                      operator: "and",
                      conditions: [{ kind: "template", expression: "true", negate: false }],
                      message: "Not transferring this call.",
                    },
                  }
                : {}),
            }],
          },
          {
            assistantId: two, memberName: "two",
            ...(options.returnTool
              ? {
                  handoffTools: [{
                    name: "to_one",
                    destinations: [{ kind: "member", toMemberName: "one" }],
                    contextEngineeringPlan: {
                      historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all",
                    },
                  }],
                }
              : {}),
          },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    return { squadId: json<any>(created).id as string, oneId: one, twoId: two };
  }

  /** One transfer through the real session, with recording wired as the worker wires it. */
  /**
   * Two narrow, test-only interleaving seams live here: `duringPrepare` and
   * `beforeRecordingRestatement`. Neither is a production lifecycle hook.
   *
   * NO THIRD SEAM without first refactoring this runner's test orchestration boundary. Two are
   * still understandable; a third turns the runner into an ad-hoc state machine. If another race
   * needs deterministic interleaving, move to one explicit transition-observer object rather than
   * accumulating positional callbacks. See docs/ROUND_4E_ARTIFACT_MEMBER_AWARENESS_LEDGER.md.
   */
  async function runTwoMember(squadId: string, label: string, options: {
    replies?: Array<() => { text: string; toolCalls: Array<{ callId: string; name: string; arguments: string }> }>;
    beforeTransfer?: (ctx: { orgId: string; callId: string; authority: RuntimeExecutionAuthority }) => Promise<void>;
    /**
     * Runs inside the structural-prepare window, i.e. AFTER the boundary is written and BEFORE
     * applyTransfer. The existing context-history seam already sits exactly there, so a race
     * can be driven deterministically without adding a lifecycle hook to the session.
     */
    duringPrepare?: () => Promise<void>;
    /**
     * Runs immediately BEFORE the destination recording restatement reaches the coordinator,
     * which is the precise point 4E.1 introduced. The sink is already a test-supplied lambda,
     * so this needs no lifecycle hook in the session itself.
     */
    beforeRecordingRestatement?: (ctx: {
      sessionId: string; callId: string;
      authority: RuntimeExecutionAuthority; recording: RecordingCoordinatorService;
    }) => Promise<void>;
    /** A routing server, so a dynamic destination can be observed rather than only refused. */
    routingServer?: { resolve: (input: unknown) => Promise<unknown> };
    /** Makes the arrival freeze fail, to prove a transfer cannot proceed without one. */
    failArrivalFreeze?: boolean;
    /** A tiny lease, so an expired-lease recovery becomes reachable without waiting. */
    leaseMs?: number;
    expectThrow?: boolean;
  } = {}) {
    const createdCall = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    expect(createdCall.statusCode).toBe(201);
    const call = json<any>(createdCall);
    const provisioned = await provisioning.provision(dispatchInput(call));
    const claim = await executions.claim(
      provisioned.id, `w2-${label}`, `j2-${label}`,
      options.leaseMs ? { leaseMs: options.leaseMs } : {},
    );
    const authority: RuntimeExecutionAuthority = {
      sessionId: provisioned.id, attempt: claim.attempt,
      workerId: `w2-${label}`, jobId: `j2-${label}`, leaseToken: claim.leaseToken,
    };
    const provider = new DeterministicRecordingProvider();
    const recording = new RecordingCoordinatorService(db, provider, new DeterministicRecordingStorage());
    const entryPlan = deriveEffectiveRecordingPlan({
      assistantVersionId: claim.admission.assistantVersionId, snapshot: claim.admission.snapshot,
    });
    await recording.ensureArtifact({ orgId, callId: call.id, plan: entryPlan });
    await recording.converge({ kind: "execution", ...authority }, {
      orgId, callId: call.id, desiredCapture: entryPlan.recordingEnabled,
    });

    const transcriptPlan = deriveEffectiveTranscriptPlan({
      assistantVersionId: claim.admission.assistantVersionId, snapshot: claim.admission.snapshot,
    });
    const artifact = await transcripts.ensureArtifact({ orgId, callId: call.id, plan: transcriptPlan });
    const sink = transcripts.createSink({
      orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: claim.attempt,
    });
    const graph = await squadResolver.resolveAdmittedSquad(orgId, claim.admission.squad!);
    // Anything the test wants to change AFTER admission happens here: the frozen snapshot is
    // already captured, so a later edit must not reach this Call.
    if (options.beforeTransfer) await options.beforeTransfer({ orgId, callId: call.id, authority });
    const harness = sessionHarness({
      replies: options.replies ?? [
        () => ({ text: "Transferring.", toolCalls: [{ callId: "p1", name: "to_two", arguments: "{}" }] }),
        () => ({ text: "Done.", toolCalls: [] }),
      ],
    });
    const logArtifact2 = await logs.ensureArtifact({
      orgId, callId: call.id,
      plan: deriveEffectiveLoggingPlan({
        assistantVersionId: claim.admission.assistantVersionId, snapshot: claim.admission.snapshot,
      }),
    });
    let live2: RuntimeSession | undefined;
    const artifactLogger2 = logs.createLogger(
      { orgId, callId: call.id, artifactId: logArtifact2.artifactId, executionAttempt: claim.attempt },
      () => live2?.loggingEnabled() ?? false,
    );
    const session = new RuntimeSession(
      claim.admission, harness.adapters, undefined,
      new RuntimeGraphDirectory(
        graph, orgId, squadResolver,
        options.routingServer as never,
        { callId: call.id, messages: () => [] },
        // Task 4's seam: a routed Squad joins the Call's universe once, under live authority,
        // before it can be entered. Without it a dynamic destination resolves to nothing.
        (routedSquadId) => app.get(DynamicUniverseFreezeService).admitRoutedSquad(authority, {
          orgId, callId: call.id, squadId: routedSquadId, source: "web",
        }).then(() => undefined),
      ), undefined,
      sink, artifactLogger2, claim.attempt,
      options.duringPrepare
        ? {
            prepare: async (input) => {
              const result = await snapshots.prepare(input);
              await options.duringPrepare!();
              return result;
            },
            complete: (input) => snapshots.complete(input),
          }
        : snapshots,
      authority,
      {
        restate: async (input) => {
          if (options.beforeRecordingRestatement) {
            await options.beforeRecordingRestatement({
              sessionId: provisioned.id, callId: call.id, authority, recording,
            });
          }
          await new RecordingRestatementService(
            app.get(CanonicalActiveMemberService), recording,
          ).restate(input.authority, {
            orgId: input.orgId, callId: input.callId,
            entry: {
              memberName: claim.admission.squad?.entryMemberName ?? "",
              snapshot: claim.admission.snapshot,
              assistantVersionId: claim.admission.assistantVersionId,
            },
          });
        },
      },
      // Arrival truth, frozen before each transfer. Wired here so the structural boundary can
      // reference the EXACT arrival that authorized it.
      {
        findFrozen: (lookup) => arrivals.findFrozen(lookup).then((arrival) => {
          if (!arrival) return null;
          const inputs = arrival.frozenInputs as {
            resolvedMemberName?: string; resolvedSquadNodeKey?: string | null;
            squadOverrides?: Record<string, unknown>; assistantOverrides?: Record<string, unknown>;
          };
          return {
            id: arrival.id,
            resolvedMemberName: inputs.resolvedMemberName ?? null,
            resolvedSquadNodeKey: inputs.resolvedSquadNodeKey ?? null,
            squadOverrides: inputs.squadOverrides ?? {},
            assistantOverrides: inputs.assistantOverrides ?? {},
          };
        }),
        freeze: (input) => {
          if (options.failArrivalFreeze) throw new Error("arrival storage unavailable");
          return arrivals.freeze(input.authority, {
            orgId: input.orgId, callId: input.callId,
            sourceHandoffGeneration: input.sourceHandoffGeneration,
            toolCallId: input.toolCallId, origin: input.origin,
            destinationKind: input.destinationKind, sourceMemberName: input.sourceMemberName,
            frozenInputs: input.frozenInputs,
          });
        },
      },
    );
    live2 = session;
    await session.start();
    let thrown: unknown;
    try {
      await harness.say(OPENING);
    } catch (error) {
      thrown = error;
    }
    const end = session.waitForEnd();
    await session.stop();
    await end.catch(() => undefined);
    if (options.expectThrow) expect(thrown).toBeTruthy();
    return {
      callId: call.id as string, segments: await segmentsOf(call.id), session, thrown,
      sessionId: provisioned.id, authority, provider, recording,
    };
  }

  async function segmentsOf(callId: string) {
    return db.db.select().from(callRecordingSegments)
      .where(eq(callRecordingSegments.callId, callId))
      .orderBy(asc(callRecordingSegments.sequence));
  }

  async function logsOf(callId: string) {
    return db.db.select().from(callArtifactLogEvents)
      .where(eq(callArtifactLogEvents.callId, callId))
      .orderBy(asc(callArtifactLogEvents.createdAt));
  }

  async function boundariesOf(callId: string) {
    return db.db.select().from(callHandoffBoundaries)
      .where(eq(callHandoffBoundaries.callId, callId))
      .orderBy(asc(callHandoffBoundaries.handoffNumber));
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


  it("keeps customer logging following its own flag, in the opposite shape to transcript", async () => {
    // A logs OFF while B and C log ON -- the inverse of the transcript matrix. A producer
    // reading a sibling's flag would show transcript's shape here instead.
    const { callId } = await runTransitions("logging");
    const members = new Set((await logsOf(callId)).map((row) => row.memberName));
    expect(members.has("b")).toBe(true);
    expect(members.has("c")).toBe(true);
    // A contributes no customer timeline at all, though it is the member that records.
    expect(members.has("a")).toBe(false);
  });

  it("never infers who was visited from a producer that can be switched off", async () => {
    // The separation 4D exists to protect: structural truth says three members were visited,
    // while every producer legitimately shows a different subset.
    const { callId } = await runTransitions("separation");
    const boundaries = await boundariesOf(callId);
    expect(boundaries.map((row) => row.toMemberName)).toEqual(["b", "c"]);
    expect(boundaries.every((row) => row.state === "completed")).toBe(true);

    const transcriptMembers = new Set((await messagesOf(callId)).map((row) => row.memberName));
    const logMembers = new Set((await logsOf(callId)).map((row) => row.memberName));
    // Neither producer's membership equals the set of members actually visited.
    expect(transcriptMembers.has("c")).toBe(false);
    expect(logMembers.has("a")).toBe(false);
  });

  it("does not start a second segment when the arriving member also records", async () => {
    // Idempotent desire. A -> B where both record: restating `true` must converge to the state
    // already held rather than stopping and starting capture for no reason.
    const { squadId } = await twoMemberSquad("idempotent", { first: true, second: true });
    const { callId, segments } = await runTwoMember(squadId, "idempotent");
    expect(segments.length).toBe(1);
    expect(await boundariesOf(callId)).toHaveLength(1);
  });

  it("does not stop twice when the arriving member also has recording off", async () => {
    // The mirror case: `false -> false` must not emit a duplicate stop.
    const { squadId } = await twoMemberSquad("already-off", { first: false, second: false });
    const { segments } = await runTwoMember(squadId, "already-off");
    expect(segments.filter((segment) => segment.endedAt !== null).length).toBeLessThanOrEqual(1);
  });


  it("changes no producer state when the handoff is refused", async () => {
    // A refused transfer is not a transition. Nothing may move: no boundary, no generation
    // bump, and recording stays under the member that is still holding the call.
    const { squadId } = await twoMemberSquad("rejected", { first: true, second: false }, { rejectAlways: true });
    const { callId, segments } = await runTwoMember(squadId, "rejected");

    expect(await boundariesOf(callId)).toHaveLength(0);
    expect((await messagesOf(callId)).every((row) => row.handoffGeneration === 0)).toBe(true);
    // The arriving member would have stopped recording. It never arrived, so capture continues.
    expect(segments).toHaveLength(1);
    expect(segments[0]!.endedAt).toBeNull();
  });

  it("uses the policy frozen at admission, not the Assistant as edited mid-call", async () => {
    // The arriving member records at admission. It is switched OFF while the Call is live, and
    // the transfer must still record -- a Call runs under the policy it was admitted with, and
    // an operator toggling a flag must not retroactively change what was captured.
    const { squadId, twoId } = await twoMemberSquad("frozen", { first: true, second: true });
    const { segments } = await runTwoMember(squadId, "frozen", {
      beforeTransfer: async () => {
        const fetched = await inject({
          method: "GET", url: `/dashboard/v1/assistants/${twoId}`, headers: { cookie },
        });
        const patched = await inject({
          method: "PATCH", url: `/dashboard/v1/assistants/${twoId}/advanced`,
          headers: { cookie, "if-match": fetched.headers.etag as string },
          payload: { recordingEnabled: false },
        });
        expect(patched.statusCode).toBe(200);
        const republished = await inject({
          method: "POST", url: `/dashboard/v1/assistants/${twoId}/publish`,
          headers: { cookie, "if-match": patched.headers.etag as string }, payload: {},
        });
        expect(republished.statusCode).toBe(200);
      },
    });

    // Still one continuous segment: the live edit did not reach this Call.
    expect(segments).toHaveLength(1);
    expect(segments[0]!.endedAt).toBeNull();
  });

  it("treats a return to the first member as a new visit, not a resumption", async () => {
    // one(rec ON) -> two(rec OFF) -> one(rec ON). The second visit to `one` is its own
    // generation and its own segment; nothing merges merely because the member name repeats.
    const { squadId } = await twoMemberSquad("round-trip", { first: true, second: false }, { returnTool: true });
    const { callId, segments } = await runTwoMember(squadId, "round-trip", {
      replies: [
        () => ({ text: "Over to two.", toolCalls: [{ callId: "r1", name: "to_two", arguments: "{}" }] }),
        () => ({ text: "Back to one.", toolCalls: [{ callId: "r2", name: "to_one", arguments: "{}" }] }),
        () => ({ text: "Done.", toolCalls: [] }),
      ],
    });

    const boundaries = await boundariesOf(callId);
    expect(boundaries.map((row) => [row.fromMemberName, row.toMemberName]))
      .toEqual([["one", "two"], ["two", "one"]]);
    // Generations, not member names, are what distinguish the two visits.
    expect(boundaries.map((row) => row.handoffNumber)).toEqual([1, 2]);
    // Recording ran, stopped for `two`, and started again as a SECOND segment.
    expect(segments.length).toBeGreaterThanOrEqual(2);
  });


  it("transfers to a member whose saved Assistant was deleted after admission", async () => {
    // The frozen snapshot is the Call's Assistant. Deleting the saved row must not reach a Call
    // already admitted against it -- and the arriving member's artifact policy must still be
    // ITS policy, not a fallback to the entry member or to a default.
    const { squadId, twoId } = await twoMemberSquad("deleted", { first: true, second: false });
    const { callId, segments } = await runTwoMember(squadId, "deleted", {
      beforeTransfer: async () => {
        const fetched = await inject({
          method: "GET", url: `/dashboard/v1/assistants/${twoId}`, headers: { cookie },
        });
        const deleted = await inject({
          method: "DELETE", url: `/dashboard/v1/assistants/${twoId}`,
          headers: { cookie, "if-match": fetched.headers.etag as string },
        });
        expect([200, 204]).toContain(deleted.statusCode);
      },
    });

    // The transfer happened against frozen state.
    const boundaries = await boundariesOf(callId);
    expect(boundaries.map((row) => row.toMemberName)).toEqual(["two"]);
    // And `two` disabled recording, so capture stopped -- proving the arriving member's own
    // policy was used rather than the entry member's or a default.
    expect(segments).toHaveLength(1);
    expect(segments[0]!.endedAt).not.toBeNull();
  });

  it("leaves every producer with the current member when a dynamic destination cannot resolve", async () => {
    // Distinct from a refusal: the handoff was permitted, the destination simply could not be
    // determined. Nothing may move on the strength of a transfer that did not happen.
    const one = await member("Dyn one", { recording: true, transcript: true, logging: true });
    const two = await member("Dyn two", { recording: false, transcript: true, logging: true });
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: "Dynamic failure",
        entryMemberName: "one",
        members: [
          {
            assistantId: one, memberName: "one",
            handoffTools: [{
              name: "to_dynamic",
              destinations: [{
                kind: "dynamic",
                // Unroutable on purpose: resolution fails rather than returning a member.
                server: { url: "https://routing.invalid.localhost/decide" },
                parameters: {},
              }],
              contextEngineeringPlan: {
                historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all",
              },
            }],
          },
          { assistantId: two, memberName: "two" },
        ],
      },
    });
    expect(created.statusCode).toBe(201);

    const { callId, segments } = await runTwoMember(json<any>(created).id, "dynamic", {
      replies: [
        () => ({ text: "Routing.", toolCalls: [{ callId: "d1", name: "to_dynamic", arguments: "{}" }] }),
        () => ({ text: "Staying here.", toolCalls: [] }),
      ],
    });

    // Non-vacuity: the handoff was genuinely ATTEMPTED and then failed to resolve. Without
    // this, zero boundaries would also be the result of the tool never being called at all,
    // and the test would pass against a runtime that never tried.
    const attempted = (await logsOf(callId)).filter((row) => row.eventType.startsWith("handoff."));
    expect(attempted.map((row) => row.eventType)).toContain("handoff.started");
    expect(attempted.some((row) => row.eventType === "handoff.completed")).toBe(false);

    // No structural transition, no generation bump, and capture still under `one`.
    expect(await boundariesOf(callId)).toHaveLength(0);
    expect((await messagesOf(callId)).every((row) => row.handoffGeneration === 0)).toBe(true);
    expect(segments).toHaveLength(1);
    expect(segments[0]!.endedAt).toBeNull();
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

  it("stops a stale execution restating recording desire for the destination", async () => {
    // 4E.1 gave the session a new way to reach recording state. If a worker that has lost the
    // Call can still travel it, the restatement is a side channel into artifact truth.
    const { squadId } = await twoMemberSquad("stale-restate", { first: true, second: false });
    let recovered = false;
    const { segments, provider, thrown } = await runTwoMember(squadId, "stale-restate", {
      leaseMs: 1,
      // Ownership is lost the only way the schema permits -- the lease lapses and another
      // worker recovers the session. A direct UPDATE of the token is rejected outright, so a
      // probe written that way proves nothing.
      beforeRecordingRestatement: async ({ sessionId }) => {
        const takeover = await executions.claim(sessionId, "w2-recover", "j2-recover");
        expect(takeover.attempt).toBeGreaterThan(0);
        recovered = true;
      },
    });
    expect(recovered, "the hook never ran, so nothing was tested").toBe(true);

    // Member two disables recording, so an unfenced restatement would stop capture here.
    // `desiredCapture` is frozen admitted policy and a ceiling, never live desire, so the
    // observable that actually distinguishes a fenced call is the provider and the segment.
    expect(provider.stopCalls, "a stale execution reached the provider").toHaveLength(0);
    expect(segments.filter((row) => row.endedAt === null),
      "a stale execution ended the running segment").toHaveLength(1);
    void thrown;
  });

  it("lets terminal state win over a destination restatement arriving after it", async () => {
    // Both members record, so a restatement that ignored terminalization would open a NEW
    // segment for the destination after the Call was already finalized.
    const { squadId } = await twoMemberSquad("terminal-mid", { first: true, second: true });
    let finalized = false;
    let finalizeResult: RecordingConvergenceResult | null = null;
    const { callId, segments } = await runTwoMember(squadId, "terminal-mid", {
      beforeRecordingRestatement: async (ctx) => {
        // The Call ends while the transfer is in flight, before the destination has stated
        // what it wants recorded.
        const finalize = () => ctx.recording.finalizeCall({ kind: "execution", ...ctx.authority }, {
          orgId, callId: ctx.callId,
        });
        finalizeResult = await finalize();
        /**
         * Convergence single-steps, and a legitimate `deferred` pass is not a failure.
         *
         * The outgoing member's segment can still be mid-stop at this instant, and one pass
         * then commits an intent rather than reaching a settled state. In production the
         * reconciler is what carries that to completion; here nothing arms one, so the pass is
         * driven to settlement through the same production entry point.
         *
         * This is NOT a sleep or a timeout: each pass reads authoritative database state and
         * acts on it, and the loop stops the moment the state says settled. Before this, the
         * test asserted terminality after a single pass and failed intermittently under load
         * for a reason that had nothing to do with the invariant it names.
         */
        for (let pass = 0; pass < 5 && !finalizeResult.settled; pass += 1) {
          finalizeResult = await finalize();
        }
        finalized = true;
      },
    });
    expect(finalized, "the hook never ran, so nothing was tested").toBe(true);
    /**
     * The setup must be proven before the consequence is asserted.
     *
     * `finalized = true` only ever meant "the hook ran". Reading it as "finalization succeeded"
     * is how a deferred convergence surfaced twenty lines later as a confusing artifact-state
     * mismatch instead of saying what actually happened.
     */
    expect(finalizeResult, "finalizeCall never returned a result").not.toBeNull();
    expect(finalizeResult!.settled, `finalization did not settle: ${finalizeResult!.detail ?? finalizeResult!.action}`).toBe(true);
    // The invariant is that terminalization is not undone: no segment is left running, and no
    // NEW segment is opened for the destination after the Call has already been finalized.
    expect(segments.every((row) => row.endedAt !== null), "a segment outlived the Call").toBe(true);
    /**
     * Read the RECORDING artifact, by kind.
     *
     * This Call also owns a transcript and a log artifact, which start `pending` and which this test never
     * finalizes. An unfiltered, unordered read returned whichever row Postgres happened to scan first; that
     * order shifts as the recording row is rewritten under load, which is why this assertion used to fail
     * intermittently with `pending` after finalization had settled (production readiness R11).
     */
    const artifacts = await db.db.select().from(callArtifacts).where(eq(callArtifacts.callId, callId));
    expect(artifacts.map((row) => row.kind).sort(), "the Call's artifact set changed").toEqual(["log", "recording", "transcript"]);
    const artifact = artifacts.find((row) => row.kind === "recording");
    expect(["finalized", "failed"], "terminal state did not win").toContain(artifact!.state);
  });

  it("points each completed boundary at the exact arrival that authorized it", async () => {
    // What Tasks 1-4 were for. A boundary previously recorded `to_member_name` -- a NAME -- and
    // two destinations may legitimately share one. The link is now an exact immutable identity.
    const { squadId } = await twoMemberSquad("arrival-link", { first: true, second: true });
    const { callId } = await runTwoMember(squadId, "arrival-link");

    const boundaries = await boundariesOf(callId);
    expect(boundaries).toHaveLength(1);
    expect(boundaries[0]!.state).toBe("completed");
    expect(boundaries[0]!.arrivalId).toEqual(expect.stringMatching(/^cra_/));

    const arrivals = await db.db.select().from(callRuntimeArrivals)
      .where(eq(callRuntimeArrivals.callId, callId));
    expect(arrivals).toHaveLength(1);
    // The exact one -- never the newest, never one found by member name or handoff number.
    expect(boundaries[0]!.arrivalId).toBe(arrivals[0]!.id);
    // And it describes the destination that was actually taken.
    expect(arrivals[0]!.destinationKind).toBe("assistant");
    expect((arrivals[0]!.frozenInputs as { toMemberName: string }).toMemberName).toBe("two");
  });

  it("does not transfer when arrival truth cannot be frozen", async () => {
    // The round's invariant, from the failure side: no successful transfer may leave an active
    // destination without immutable arrival truth. A freeze that cannot commit CANCELS the
    // transfer rather than proceeding without it.
    const { squadId } = await twoMemberSquad("arrival-fail", { first: true, second: false });
    const { callId, segments } = await runTwoMember(squadId, "arrival-fail", {
      failArrivalFreeze: true,
    });

    expect(await boundariesOf(callId)).toHaveLength(0);
    const rows = await db.db.select().from(callRuntimeArrivals)
      .where(eq(callRuntimeArrivals.callId, callId));
    expect(rows).toHaveLength(0);
    // Member one records; member two does not. Capture still running proves the transfer was
    // genuinely abandoned rather than completed without a record of it.
    expect(segments.filter((row) => row.endedAt === null)).toHaveLength(1);
  });

  it("keeps arrival and boundary truth when every artifact producer is silent", async () => {
    // The property C.5+ depends on. Structural truth is not an artifact: a Call where recording,
    // transcription and logging are all disabled still has a configuration history, and the
    // active member must be resolvable from it with zero producer rows to read.
    const one = await member("Silent one", { recording: false, transcript: false, logging: false });
    const two = await member("Silent two", { recording: false, transcript: false, logging: false });
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: `Silent ${Math.random().toString(36).slice(2, 7)}`,
        entryMemberName: "one",
        members: [
          {
            assistantId: one, memberName: "one",
            handoffTools: [{ name: "to_two", destinations: [{ kind: "member", toMemberName: "two" }] }],
          },
          { assistantId: two, memberName: "two" },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    const { callId } = await runTwoMember(json<any>(created).id, "silent");

    // Every producer is silent...
    expect(await segmentsOf(callId)).toHaveLength(0);
    expect(await messagesOf(callId)).toHaveLength(0);
    expect(await logsOf(callId)).toHaveLength(0);

    // ...and the structure is complete anyway.
    const boundaries = await boundariesOf(callId);
    expect(boundaries).toHaveLength(1);
    expect(boundaries[0]!.state).toBe("completed");
    expect(boundaries[0]!.toMemberName).toBe("two");
    const arrivals = await db.db.select().from(callRuntimeArrivals)
      .where(eq(callRuntimeArrivals.callId, callId));
    expect(arrivals).toHaveLength(1);
    expect(boundaries[0]!.arrivalId).toBe(arrivals[0]!.id);
  });

  it("replays a frozen dynamic arrival instead of asking the routing server again", async () => {
    /**
     * The property: an external routing server is consulted at most once per logical handoff.
     *
     * A frozen arrival is the Call's committed answer. Asking again -- even though the freeze
     * would refuse to overwrite -- lets a different answer exist at all, gives an external system
     * a second chance to influence a transfer already decided, and is a real side effect on
     * someone else's infrastructure.
     *
     * The arrival is frozen BEFORE the session runs, because that is the only shape that
     * discriminates. An ordinary Call asks the server exactly once whether or not replay works,
     * so a test that merely counts one call passes either way -- the first version of this test
     * did, and a mutation disabling replay left it green.
     */
    const { squadId, twoId } = await twoMemberSquad("replay-dynamic", { first: true, second: true });
    const created = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: `Replay Dyn ${Math.random().toString(36).slice(2, 7)}`,
        entryMemberName: "one",
        members: [
          {
            assistantId: twoId, memberName: "one",
            handoffTools: [{
              name: "to_dynamic",
              destinations: [{ kind: "dynamic", server: { url: "https://routing.test.invalid/decide" } }],
            }],
          },
        ],
      },
    });
    expect(created.statusCode).toBe(201);

    let asked = 0;
    const routingServer = {
      resolve: async () => { asked += 1; return { outcome: "squad" as const, squadId, entryMemberName: "two" }; },
    };

    const { callId } = await runTwoMember(json<any>(created).id, "replay-dyn", {
      routingServer,
      replies: [
        () => ({ text: "Routing.", toolCalls: [{ callId: "dyn-1", name: "to_dynamic", arguments: "{}" }] }),
        () => ({ text: "Done.", toolCalls: [] }),
      ],
      // The Call already owns an answer for this exact invocation, as it would after a retry.
      beforeTransfer: async (ctx) => {
        await app.get(DynamicUniverseFreezeService).admitRoutedSquad(ctx.authority, {
          orgId: ctx.orgId, callId: ctx.callId, squadId, source: "web",
        });
        await arrivals.freeze(ctx.authority, {
          orgId: ctx.orgId, callId: ctx.callId,
          sourceHandoffGeneration: 0, toolCallId: "dyn-1",
          origin: "dynamic", destinationKind: "squad", sourceMemberName: "one",
          frozenInputs: {
            resolvedMemberName: "two", resolvedSquadNodeKey: squadId,
            squadOverrides: {}, assistantOverrides: {},
          },
        });
      },
    });

    // Never consulted: the Call replayed what it had already committed to.
    expect(asked, "the routing server was asked about a transfer the Call had already decided").toBe(0);
    // And the transfer still happened, to the member the frozen arrival names.
    const boundaries = await boundariesOf(callId);
    expect(boundaries).toHaveLength(1);
    expect(boundaries[0]!.state).toBe("completed");
    expect(boundaries[0]!.toMemberName).toBe("two");
  });
});
