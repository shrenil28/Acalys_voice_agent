import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  assistantVersions, callArtifactContextSnapshots, callArtifactMessages, callHandoffBoundaries,
  callRuntimeResolutions, squadMembers, squads,
} from "../../src/common/db/schema.js";
import type { TransportDispatchInput } from "../../src/modules/calls/call-transport-provider.js";
import { RuntimeExecutionService } from "../../src/modules/runtime/runtime-execution.service.js";
import { RuntimeProvisioningService } from "../../src/modules/runtime/runtime-provisioning.service.js";
import { RuntimeToolResolutionService } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import type {
  EnsureRuntimeAgentDispatchInput, EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter,
} from "../../src/modules/runtime/runtime-room-adapter.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";
import { RuntimeGraphDirectory } from "../../src/modules/runtime/runtime-graph-directory.js";
import { RuntimeSquadResolutionService } from "../../src/modules/runtime/runtime-squad-resolution.service.js";
import type { RuntimeExecutionAuthority } from "../../src/modules/runtime/runtime-execution-fence.js";
import {
  ArtifactHistorySelectorService, HistoryDegradedError,
} from "../../src/modules/runtime/context-history/artifact-history-selector.service.js";
import {
  CallArtifactHistoryResolutionService, FinalActiveMemberUnresolvedError,
} from "../../src/modules/runtime/context-history/call-artifact-history-resolution.service.js";
import {
  deriveEffectiveFullMessageHistoryPlan,
} from "../../src/modules/runtime/context-history/full-message-history-plan.js";
import {
  resolveFullMessageHistoryEffective,
} from "../../src/modules/runtime/context-history/full-message-history-policy.js";
import { ArrivalFreezeService } from "../../src/modules/runtime/arrivals/arrival-freeze.service.js";
import { ContextSnapshotService } from "../../src/modules/runtime/context-history/context-snapshot.service.js";
import type {
  RuntimeContextHistorySink,
} from "../../src/modules/runtime/context-history/runtime-context-history-sink.js";
import { TranscriptCaptureService } from "../../src/modules/runtime/transcript/transcript-capture.service.js";
import { deriveEffectiveTranscriptPlan } from "../../src/modules/runtime/transcript/transcript-plan.js";
import {
  assistantVersionSnapshotHash, verifyAssistantVersionSnapshot,
} from "../../src/modules/assistants/assistant-version-integrity.js";
import { AssistantVersionSnapshotSchema } from "../../src/modules/assistants/assistant-version.schemas.js";
import { sessionHarness } from "../helpers/runtime-session-harness.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Round 4D.2 -- which history a finished Call's artifact carries, against real PostgreSQL.
 *
 * The invariant this suite exists to protect:
 *
 *   The FINAL ACTIVE member's FROZEN ADMITTED `fullMessageHistoryEnabled` -- and nothing else --
 *   decides between the two Round 4D.1 selectors. Not the entry member's value, not a member
 *   that merely produced the last transcript/log/recording row, not the current saved Assistant,
 *   not an execution attempt. When the structural record cannot say who was final, the answer
 *   is an error, never a plausible-looking guess.
 *
 * The selectors themselves are Round 4D.1's and are exercised here only through the resolution
 * boundary; their own semantics are pinned in `call-artifact-context-history.e2e.spec.ts`.
 */

const PASSWORD = "correct-horse-battery-staple";
const OPENING = "I need to pay my bill";
const FAREWELL = "One moment, connecting you to payments.";
const ARRIVAL = "Payments here, what can I settle for you?";

type Owner = { cookie: string; orgId: string };

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

class FakeRoomAdapter implements RuntimeRoomAdapter {
  readonly provider = "livekit" as const;
  readonly serverUrl = "wss://runtime.test.invalid";
  private dispatches = 0;
  async ensureRoom(_input: EnsureRuntimeRoomInput): Promise<void> {}
  async ensureAgentDispatch(_input: EnsureRuntimeAgentDispatchInput): Promise<{ dispatchId: string }> {
    this.dispatches += 1;
    return { dispatchId: `AD_hr_${this.dispatches}` };
  }
  async mintParticipant(_input: MintRuntimeParticipantInput) {
    return { participantToken: "signed-token", expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(): Promise<void> {}
  async deleteRoom(): Promise<void> {}
}

describe.sequential("Call artifact history resolution", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let executions: RuntimeExecutionService;
  let provisioning: RuntimeProvisioningService;
  let transcripts: TranscriptCaptureService;
  let squadResolver: RuntimeSquadResolutionService;
  let snapshots: ContextSnapshotService;
  let arrivals: ArrivalFreezeService;
  let selector: ArtifactHistorySelectorService;
  let resolution: CallArtifactHistoryResolutionService;
  let primary: Owner;

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  async function signup(email: string, organizationName: string): Promise<Owner> {
    const response = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email, password: PASSWORD, organizationName },
    });
    expect(response.statusCode).toBe(201);
    return {
      cookie: sessionCookie(response.headers["set-cookie"]),
      orgId: json<any>(response).organization.id as string,
    };
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    executions = app.get(RuntimeExecutionService);
    transcripts = app.get(TranscriptCaptureService);
    squadResolver = app.get(RuntimeSquadResolutionService);
    snapshots = app.get(ContextSnapshotService);
    arrivals = app.get(ArrivalFreezeService);
    selector = app.get(ArtifactHistorySelectorService);
    // Resolved from the container rather than constructed, so a provider this service depends
    // on going unregistered fails HERE rather than at application startup in production.
    resolution = app.get(CallArtifactHistoryResolutionService);
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));
    primary = await signup("history-resolution-owner@example.com", "History Resolution Org");
  });

  afterAll(async () => { await app?.close(); });

  /**
   * An Assistant published with an explicit artifact posture.
   *
   * Every producer is settable independently, because the point of several tests below is that
   * a member with recording, transcript or logging OFF still governs the history mode.
   */
  async function publishedAssistant(name: string, options: {
    fullMessageHistoryEnabled?: boolean;
    transcriptEnabled?: boolean;
    loggingEnabled?: boolean;
    recordingEnabled?: boolean;
    owner?: Owner;
  } = {}): Promise<string> {
    const owner = options.owner ?? primary;
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: owner.cookie }, payload: { name },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);

    const advanced = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/advanced`,
      headers: { cookie: owner.cookie, "if-match": created.headers.etag as string },
      payload: {
        transcriptPlan: { enabled: options.transcriptEnabled ?? true, assistantName: "", userName: "" },
        ...(options.loggingEnabled === undefined ? {} : { loggingEnabled: options.loggingEnabled }),
        ...(options.recordingEnabled === undefined ? {} : { recordingEnabled: options.recordingEnabled }),
        ...(options.fullMessageHistoryEnabled === undefined
          ? {}
          : { fullMessageHistoryEnabled: options.fullMessageHistoryEnabled }),
      },
    });
    expect(advanced.statusCode).toBe(200);
    // Non-vacuity: the flag must actually have landed on the Assistant before it is published,
    // or every history-mode assertion below would be asserting over the default.
    if (options.fullMessageHistoryEnabled !== undefined) {
      expect(json<any>(advanced).advanced.fullMessageHistoryEnabled).toBe(options.fullMessageHistoryEnabled);
    }

    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie: owner.cookie, "if-match": advanced.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    return assistant.id as string;
  }

  function dispatchInput(call: any, owner: Owner): TransportDispatchInput {
    return {
      attemptId: "cda_01hzy3y5qw7kc7m0vp8eyz2g2a",
      callId: call.id,
      orgId: owner.orgId,
      providerIdempotencyKey: `acalys-call-${call.id}`,
      runtime: {
        assistantVersionId: call.resolvedAssistantVersionId,
        assistantVersion: call.resolvedAssistantVersion,
        toolVersions: [],
      },
    };
  }

  /** Two members, each with its own history posture, and an optional way back to the first. */
  async function historySquad(label: string, options: {
    greeter: boolean | undefined;
    payments: boolean | undefined;
    returnTool?: boolean;
  }): Promise<{ squadId: string; greeterId: string; paymentsId: string }> {
    const greeterId = await publishedAssistant(`History greeter ${label}`, {
      ...(options.greeter === undefined ? {} : { fullMessageHistoryEnabled: options.greeter }),
    });
    const paymentsId = await publishedAssistant(`History payments ${label}`, {
      ...(options.payments === undefined ? {} : { fullMessageHistoryEnabled: options.payments }),
    });
    const response = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie: primary.cookie },
      payload: {
        name: `History squad ${label}`,
        entryMemberName: "greeter",
        members: [
          {
            assistantId: greeterId, memberName: "greeter",
            handoffTools: [{
              name: "handoff_to_payments",
              destinations: [{ kind: "member", toMemberName: "payments" }],
              /**
               * `last-n` with a count of 1, deliberately, and NOT `full`.
               *
               * A handoff that carries the whole conversation makes the final context identical
               * to the full history, so "the resolver chose full" and "the resolver chose final"
               * would produce byte-identical answers and every assertion below would pass no
               * matter which selector ran. Carrying strictly less is what makes the two modes
               * distinguishable at all.
               */
              contextEngineeringPlan: {
                historyMode: "last-n", lastMessageCount: 1,
                includePreviousSystemPrompt: false, variableMode: "all",
              },
              messages: [
                { type: "request-start", variants: [{ contentMode: "custom", content: FAREWELL }] },
                { type: "request-complete", role: "system", variants: [{ contentMode: "custom", content: ARRIVAL }] },
              ],
            }],
          },
          {
            assistantId: paymentsId, memberName: "payments",
            ...(options.returnTool
              ? {
                  handoffTools: [{
                    name: "handoff_to_greeter",
                    destinations: [{ kind: "member", toMemberName: "greeter" }],
                    contextEngineeringPlan: {
                      historyMode: "last-n", lastMessageCount: 1,
                      includePreviousSystemPrompt: false, variableMode: "all",
                    },
                  }],
                }
              : {}),
          },
        ],
      },
    });
    expect(response.statusCode).toBe(201);
    return { squadId: json<any>(response).id as string, greeterId, paymentsId };
  }

  const toPayments = (text: string) => () => ({
    text, toolCalls: [{ callId: "c1", name: "handoff_to_payments", arguments: "{}" }],
  });
  const toGreeter = (text: string) => () => ({
    text, toolCalls: [{ callId: "c2", name: "handoff_to_greeter", arguments: "{}" }],
  });
  const settled = () => ({ text: "Your balance is settled.", toolCalls: [] });

  /** A Squad Call carried to a live, leased execution, exactly as the media worker carries it. */
  async function liveSquadCall(input: { squadId: string; workerId: string; priorAttempts?: number }) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: primary.cookie },
      payload: { transport: { type: "web" }, squadId: input.squadId },
    });
    expect(created.statusCode).toBe(201);
    const call = json<any>(created);
    const provisioned = await provisioning.provision(dispatchInput(call, primary));

    for (let index = 0; index < (input.priorAttempts ?? 0); index += 1) {
      await executions.claim(provisioned.id, `${input.workerId}-prior-${index}`, `job-prior-${index}`, { leaseMs: 10 });
      await new Promise<void>((resolve) => { setTimeout(resolve, 40); });
    }

    const claim = await executions.claim(provisioned.id, input.workerId, `job-${input.workerId}`);
    const graph = await squadResolver.resolveAdmittedSquad(primary.orgId, claim.admission.squad!);
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: claim.admission.assistantVersionId,
      snapshot: claim.admission.snapshot,
    });
    const artifact = await transcripts.ensureArtifact({ orgId: primary.orgId, callId: call.id, plan });
    const sink = transcripts.createSink({
      orgId: primary.orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: claim.attempt,
    });
    const authority: RuntimeExecutionAuthority = {
      sessionId: provisioned.id,
      attempt: claim.attempt,
      workerId: input.workerId,
      jobId: `job-${input.workerId}`,
      leaseToken: claim.leaseToken,
    };
    return {
      callId: call.id as string,
      claim,
      sink,
      authority,
      directory: new RuntimeGraphDirectory(graph, primary.orgId, squadResolver),
    };
  }

  /** Drives a Squad conversation through the REAL session, wired the way the worker wires it. */
  async function runTransfer(input: {
    squadId: string;
    workerId: string;
    replies: Array<() => { text: string; toolCalls: Array<{ callId: string; name: string; arguments: string }> }>;
    utterances?: string[];
    priorAttempts?: number;
    /** Same seam the 4D.1 suite uses to leave a boundary genuinely `prepared`. */
    contextHistory?: RuntimeContextHistorySink;
  }) {
    const live = await liveSquadCall({
      squadId: input.squadId,
      workerId: input.workerId,
      ...(input.priorAttempts ? { priorAttempts: input.priorAttempts } : {}),
    });
    const harness = sessionHarness({ replies: input.replies });
    const session = new RuntimeSession(
      live.claim.admission, harness.adapters, undefined, live.directory, undefined,
      live.sink, undefined, live.claim.attempt, input.contextHistory ?? snapshots, live.authority,
      // Arrival truth, as production wires it. Without this the fixture produces Calls admitted
      // under arrival semantics whose completed boundaries name no arrival -- which the resolver
      // correctly reads as a gap in the record rather than as history to interpret.
      undefined,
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
        freeze: (freezeInput) => arrivals.freeze(freezeInput.authority, {
          orgId: freezeInput.orgId, callId: freezeInput.callId,
          sourceHandoffGeneration: freezeInput.sourceHandoffGeneration,
          toolCallId: freezeInput.toolCallId, origin: freezeInput.origin,
          destinationKind: freezeInput.destinationKind,
          sourceMemberName: freezeInput.sourceMemberName,
          frozenInputs: freezeInput.frozenInputs,
        }),
      },
    );
    await session.start();
    for (const utterance of input.utterances ?? [OPENING]) await harness.say(utterance);
    await session.stop();
    return live;
  }

  /** A standalone (non-Squad) Assistant Call, driven end to end. */
  async function runStandalone(input: {
    assistantId: string; workerId: string; utterances: string[]; replies?: string[];
  }) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: primary.cookie },
      payload: { transport: { type: "web" }, assistantId: input.assistantId },
    });
    expect(created.statusCode).toBe(201);
    const call = json<any>(created);
    const provisioned = await provisioning.provision(dispatchInput(call, primary));
    const claim = await executions.claim(provisioned.id, input.workerId, `job-${input.workerId}`);
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: claim.admission.assistantVersionId,
      snapshot: claim.admission.snapshot,
    });
    const artifact = await transcripts.ensureArtifact({ orgId: primary.orgId, callId: call.id, plan });
    const sink = transcripts.createSink({
      orgId: primary.orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: claim.attempt,
    });
    const harness = sessionHarness({ replies: input.replies ?? [] });
    const session = new RuntimeSession(
      claim.admission, harness.adapters, undefined, undefined, undefined, sink, undefined, claim.attempt,
    );
    await session.start();
    for (const utterance of input.utterances) await harness.say(utterance);
    await session.stop();
    return { callId: call.id as string, claim };
  }

  async function messagesOf(callId: string) {
    return db.db.select().from(callArtifactMessages)
      .where(eq(callArtifactMessages.callId, callId))
      .orderBy(callArtifactMessages.executionAttempt, callArtifactMessages.sequence);
  }

  /**
   * A completed transfer, asserted to have actually happened.
   *
   * Every history-mode test below depends on the handoff having landed; without this check a
   * squad whose transfer silently failed would look exactly like a no-handoff Call and quietly
   * assert the entry member's policy while claiming to assert the destination's.
   */
  async function transferredCall(label: string, options: {
    greeter: boolean | undefined; payments: boolean | undefined; returnTool?: boolean;
    replies?: Array<() => { text: string; toolCalls: Array<{ callId: string; name: string; arguments: string }> }>;
    utterances?: string[];
    priorAttempts?: number;
    contextHistory?: RuntimeContextHistorySink;
  }) {
    const squad = await historySquad(label, {
      greeter: options.greeter,
      payments: options.payments,
      ...(options.returnTool ? { returnTool: true } : {}),
    });
    const live = await runTransfer({
      squadId: squad.squadId,
      workerId: `worker-${label}`,
      replies: options.replies ?? [toPayments("Passing you across."), settled],
      ...(options.utterances ? { utterances: options.utterances } : {}),
      ...(options.priorAttempts ? { priorAttempts: options.priorAttempts } : {}),
      ...(options.contextHistory ? { contextHistory: options.contextHistory } : {}),
    });
    const boundaries = await db.db.select().from(callHandoffBoundaries)
      .where(eq(callHandoffBoundaries.callId, live.callId))
      .orderBy(callHandoffBoundaries.handoffNumber);
    return { ...live, ...squad, boundaries };
  }

  // ---------------------------------------------------------------------------------------
  // The policy seam itself, with no database in the way.
  // ---------------------------------------------------------------------------------------

  describe.sequential("the policy seam", () => {
    it("maps the final member's frozen value onto a selector, and nothing else onto one", () => {
      expect(resolveFullMessageHistoryEffective(true)).toBe("full");
      expect(resolveFullMessageHistoryEffective(false)).toBe("final");
    });

    it("upcasts a version published before the field existed to the documented default", () => {
      const snapshot = AssistantVersionSnapshotSchema.parse({
        schemaVersion: 2,
        name: "Legacy",
        transcriber: { provider: "deepgram", model: "Nova 3", language: "en-US" },
        model: {
          provider: "openai", model: "gpt-4o", temperature: 0.7,
          systemPrompt: "s", firstMessage: "hi", firstMessageMode: "assistant-speaks-first",
        },
        voice: { provider: "acalys", voiceId: "elliot-acalys-001", name: "Elliot" },
        tools: [],
        analysis: {
          structuredDataSchema: "{}", summaryPrompt: "p",
          successEvaluationPrompt: "q", successEvaluationRubric: "Checklist",
        },
        advanced: {
          silenceTimeoutSeconds: 30, maxDurationSeconds: 600, backgroundSound: "off",
          recordingEnabled: true, privacyMode: false,
        },
        reusableTools: [],
        files: [],
      });

      // Absent on the snapshot -- the field did not exist when it was published.
      expect(snapshot.advanced.fullMessageHistoryEnabled).toBeUndefined();
      const plan = deriveEffectiveFullMessageHistoryPlan({ assistantVersionId: "ver_legacy", snapshot });
      expect(plan).toEqual({
        fullMessageHistoryEnabled: false,
        evidence: { source: "upcast_default", assistantVersionId: "ver_legacy" },
      });
      // And that upcast is a READ-side act only: parsing must not have injected the key, or
      // every version published before 4D.2 would fail its immutable content-hash check.
      expect(Object.prototype.hasOwnProperty.call(snapshot.advanced, "fullMessageHistoryEnabled")).toBe(false);
    });

    it("reports a stored value as admitted evidence rather than as an upcast", () => {
      const base = {
        schemaVersion: 2 as const,
        name: "Modern",
        transcriber: { provider: "deepgram" as const, model: "Nova 3", language: "en-US" },
        model: {
          provider: "openai" as const, model: "gpt-4o", temperature: 0.7,
          systemPrompt: "s", firstMessage: "hi", firstMessageMode: "assistant-speaks-first" as const,
        },
        voice: { provider: "acalys" as const, voiceId: "elliot-acalys-001", name: "Elliot" },
        tools: [],
        analysis: {
          structuredDataSchema: "{}", summaryPrompt: "p",
          successEvaluationPrompt: "q", successEvaluationRubric: "Checklist" as const,
        },
        reusableTools: [],
        files: [],
      };
      for (const stored of [true, false]) {
        const snapshot = AssistantVersionSnapshotSchema.parse({
          ...base,
          advanced: {
            silenceTimeoutSeconds: 30, maxDurationSeconds: 600, backgroundSound: "off",
            recordingEnabled: true, privacyMode: false, fullMessageHistoryEnabled: stored,
          },
        });
        expect(deriveEffectiveFullMessageHistoryPlan({ assistantVersionId: "ver_modern", snapshot })).toEqual({
          fullMessageHistoryEnabled: stored,
          evidence: { source: "admitted_assistant_version", assistantVersionId: "ver_modern" },
        });
      }
    });
  });

  // ---------------------------------------------------------------------------------------
  // Historical snapshot compatibility -- B2.
  // ---------------------------------------------------------------------------------------

  describe.sequential("historical version compatibility", () => {
    it("leaves the content hash of a version published before the field untouched", async () => {
      const assistantId = await publishedAssistant("Hash stability", { fullMessageHistoryEnabled: true });
      const [row] = await db.db.select().from(assistantVersions)
        .where(and(eq(assistantVersions.orgId, primary.orgId), eq(assistantVersions.assistantId, assistantId)))
        .limit(1);
      expect(row).toBeDefined();
      // The version as actually published carries the field, and verifies.
      expect((row!.snapshot as any).advanced.fullMessageHistoryEnabled).toBe(true);
      expect(verifyAssistantVersionSnapshot(row!).advanced.fullMessageHistoryEnabled).toBe(true);

      /**
       * The same snapshot with the key stripped back out IS a row published before Round 4D.2.
       * A stored version cannot be rewritten -- `assistant version snapshot fields are
       * immutable` is enforced by trigger -- so the historical form is reconstructed here and
       * checked directly, which is what the runtime's integrity check would do to it.
       *
       * If the snapshot schema ever grows a Zod default for this field, parsing injects the
       * key, the canonical form changes, and the hash below stops matching -- retroactively
       * failing the integrity check on EVERY version published before 4D.2. That regression is
       * exactly what this pins.
       */
      const legacy = JSON.parse(JSON.stringify(row!.snapshot)) as Record<string, any>;
      delete legacy.advanced.fullMessageHistoryEnabled;
      const legacyHash = assistantVersionSnapshotHash(legacy as never);
      const reparsed = AssistantVersionSnapshotSchema.parse(legacy);
      expect(assistantVersionSnapshotHash(reparsed)).toBe(legacyHash);
      // Parsing must not have materialised the key, in the object or in its canonical form.
      expect(Object.prototype.hasOwnProperty.call(reparsed.advanced, "fullMessageHistoryEnabled")).toBe(false);
      expect(JSON.stringify(reparsed)).not.toContain("fullMessageHistoryEnabled");
      // And the runtime view of that historical version is the documented default.
      expect(deriveEffectiveFullMessageHistoryPlan({
        assistantVersionId: row!.id, snapshot: reparsed,
      }).fullMessageHistoryEnabled).toBe(false);
      // Verified through the REAL integrity boundary, exactly as an admitted Call would.
      expect(verifyAssistantVersionSnapshot({
        id: row!.id, snapshot: legacy, snapshotHash: legacyHash,
      }).advanced.fullMessageHistoryEnabled).toBeUndefined();
    });

    it("keeps an existing true through an unrelated partial advanced update", async () => {
      const created = await inject({
        method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: primary.cookie },
        payload: { name: "Partial update preservation" },
      });
      expect(created.statusCode).toBe(201);
      const assistant = json<any>(created);

      const enabled = await inject({
        method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/advanced`,
        headers: { cookie: primary.cookie, "if-match": created.headers.etag as string },
        payload: { fullMessageHistoryEnabled: true },
      });
      expect(enabled.statusCode).toBe(200);
      expect(json<any>(enabled).advanced.fullMessageHistoryEnabled).toBe(true);

      /**
       * A patch that never mentions the field.
       *
       * The live schema carries a `.default(false)`, so a merge order that let the default win
       * over the stored value would silently erase a deliberate `true` every time an operator
       * changed something unrelated -- the quietest possible way to lose a customer's setting.
       */
      const unrelated = await inject({
        method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/advanced`,
        headers: { cookie: primary.cookie, "if-match": enabled.headers.etag as string },
        payload: { silenceTimeoutSeconds: 45 },
      });
      expect(unrelated.statusCode).toBe(200);
      expect(json<any>(unrelated).advanced.silenceTimeoutSeconds).toBe(45);
      expect(json<any>(unrelated).advanced.fullMessageHistoryEnabled).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------------------
  // The governing matrix -- B10.
  // ---------------------------------------------------------------------------------------

  describe.sequential("which member's frozen policy governs", () => {
    it("uses full history when the arriving member enabled it and the entry member did not", async () => {
      const { callId, boundaries } = await transferredCall("false-to-true", { greeter: false, payments: true });
      expect(boundaries.map((row) => row.state)).toEqual(["completed"]);

      const selection = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(selection.mode).toBe("full");
      expect(selection.member.memberName).toBe("payments");
      expect(selection.member.source).toBe("squad_handoff_destination");
      expect(selection.plan.fullMessageHistoryEnabled).toBe(true);

      const rows = await resolution.selectHistory({ orgId: primary.orgId, callId });
      expect(rows).toEqual(await selector.selectFullHistory({ orgId: primary.orgId, callId }));
      // Non-vacuity: the two modes must actually differ for this Call, or "full was chosen"
      // would be indistinguishable from "final was chosen".
      const final = await selector.selectFinalContext({ orgId: primary.orgId, callId });
      expect(rows.length).toBeGreaterThan(final.length);
    });

    it("uses final context when the arriving member disabled it and the entry member did not", async () => {
      const { callId, boundaries } = await transferredCall("true-to-false", { greeter: true, payments: false });
      expect(boundaries.map((row) => row.state)).toEqual(["completed"]);

      const selection = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(selection.mode).toBe("final");
      expect(selection.member.memberName).toBe("payments");

      const rows = await resolution.selectHistory({ orgId: primary.orgId, callId });
      expect(rows).toEqual(await selector.selectFinalContext({ orgId: primary.orgId, callId }));
      expect(rows.length).toBeLessThan((await selector.selectFullHistory({ orgId: primary.orgId, callId })).length);
    });

    it("follows the caller back: A(false) -> B(true) -> A(false) ends in final context", async () => {
      const { callId, boundaries } = await transferredCall("false-true-false", {
        greeter: false, payments: true, returnTool: true,
        replies: [toPayments("Passing you across."), toGreeter("Sending you back."), settled],
      });
      // Two completed transfers, so the LAST one -- not the first, and not the entry member --
      // is what the policy must be read from.
      expect(boundaries.map((row) => row.state)).toEqual(["completed", "completed"]);
      expect(boundaries.at(-1)!.toMemberName).toBe("greeter");

      const selection = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(selection.mode).toBe("final");
      expect(selection.member.memberName).toBe("greeter");
    });

    it("follows the caller back: A(true) -> B(false) -> A(true) ends in full history", async () => {
      const { callId, boundaries } = await transferredCall("true-false-true", {
        greeter: true, payments: false, returnTool: true,
        replies: [toPayments("Passing you across."), toGreeter("Sending you back."), settled],
      });
      expect(boundaries.map((row) => row.state)).toEqual(["completed", "completed"]);
      expect(boundaries.at(-1)!.toMemberName).toBe("greeter");

      const selection = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(selection.mode).toBe("full");
      expect(selection.member.memberName).toBe("greeter");
    });

    it("uses the entry member when the Call never handed off", async () => {
      const squad = await historySquad("no-handoff", { greeter: true, payments: false });
      const live = await runTransfer({
        squadId: squad.squadId, workerId: "worker-no-handoff", replies: [settled],
      });
      const boundaries = await db.db.select().from(callHandoffBoundaries)
        .where(eq(callHandoffBoundaries.callId, live.callId));
      // The entry member is final because nothing moved, not because a transfer was lost.
      expect(boundaries).toHaveLength(0);

      const selection = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId: live.callId });
      expect(selection.mode).toBe("full");
      expect(selection.member.memberName).toBe("greeter");
      expect(selection.member.source).toBe("squad_entry_member");
    });

    it("uses the standalone Assistant's own frozen value when there is no Squad at all", async () => {
      for (const enabled of [true, false]) {
        const assistantId = await publishedAssistant(`Standalone ${enabled}`, { fullMessageHistoryEnabled: enabled });
        const { callId } = await runStandalone({
          assistantId, workerId: `worker-standalone-${enabled}`,
          utterances: ["Hello there"], replies: ["Hi, how can I help?"],
        });
        const selection = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
        expect(selection.mode).toBe(enabled ? "full" : "final");
        expect(selection.member.source).toBe("standalone_assistant");
        expect(selection.member.memberName).toBeNull();
      }
    });

    it("resolves deterministically for a one-message Call", async () => {
      const assistantId = await publishedAssistant("One message", { fullMessageHistoryEnabled: true });
      const { callId } = await runStandalone({
        assistantId, workerId: "worker-one-message", utterances: ["Just this"], replies: [],
      });
      const rows = await messagesOf(callId);
      expect(rows.length).toBeGreaterThan(0);

      const first = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      const second = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(first.mode).toBe("full");
      expect(second.mode).toBe(first.mode);
      expect(await resolution.selectHistory({ orgId: primary.orgId, callId }))
        .toEqual(await resolution.selectHistory({ orgId: primary.orgId, callId }));
    });
  });

  // ---------------------------------------------------------------------------------------
  // Producer silence is not evidence about the member -- the 4E separation, applied to 4D.2.
  // ---------------------------------------------------------------------------------------

  describe.sequential("artifact producers do not decide the member", () => {
    /**
     * The final member is deliberately the one that leaves the LEAST evidence behind.
     *
     * A resolver that asked "who wrote the last transcript/log/recording row" would answer
     * `greeter` in every case here and pick the wrong policy -- which is the whole reason
     * structural truth and producer truth are kept apart.
     */
    async function silentFinalMember(label: string, options: {
      transcriptEnabled?: boolean; loggingEnabled?: boolean; recordingEnabled?: boolean;
    }) {
      const greeterId = await publishedAssistant(`Silent greeter ${label}`, { fullMessageHistoryEnabled: false });
      const paymentsId = await publishedAssistant(`Silent payments ${label}`, {
        fullMessageHistoryEnabled: true, ...options,
      });
      const response = await inject({
        method: "POST", url: "/dashboard/v1/squads", headers: { cookie: primary.cookie },
        payload: {
          name: `Silent squad ${label}`,
          entryMemberName: "greeter",
          members: [
            {
              assistantId: greeterId, memberName: "greeter",
              handoffTools: [{
                name: "handoff_to_payments",
                destinations: [{ kind: "member", toMemberName: "payments" }],
                contextEngineeringPlan: {
                  historyMode: "last-n", lastMessageCount: 1,
                  includePreviousSystemPrompt: false, variableMode: "all",
                },
                messages: [
                  { type: "request-start", variants: [{ contentMode: "custom", content: FAREWELL }] },
                  { type: "request-complete", role: "system", variants: [{ contentMode: "custom", content: ARRIVAL }] },
                ],
              }],
            },
            { assistantId: paymentsId, memberName: "payments" },
          ],
        },
      });
      expect(response.statusCode).toBe(201);
      const live = await runTransfer({
        squadId: json<any>(response).id as string,
        workerId: `worker-silent-${label}`,
        replies: [toPayments("Passing you across."), settled],
      });
      const boundaries = await db.db.select().from(callHandoffBoundaries)
        .where(eq(callHandoffBoundaries.callId, live.callId));
      expect(boundaries.map((row) => row.state)).toEqual(["completed"]);
      return live.callId;
    }

    it("lets a final member with transcript capture disabled still govern the mode", async () => {
      const callId = await silentFinalMember("transcript", { transcriptEnabled: false });
      const selection = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(selection.member.memberName).toBe("payments");
      expect(selection.mode).toBe("full");
    });

    it("lets a final member with logging disabled still govern the mode", async () => {
      const callId = await silentFinalMember("logging", { loggingEnabled: false });
      const selection = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(selection.member.memberName).toBe("payments");
      expect(selection.mode).toBe("full");
    });

    it("lets a final member with recording disabled still govern the mode", async () => {
      const callId = await silentFinalMember("recording", { recordingEnabled: false });
      const selection = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(selection.member.memberName).toBe("payments");
      expect(selection.mode).toBe("full");
    });

    it("governs even when the final member's own segment captured nothing at all", async () => {
      const callId = await silentFinalMember("zero-rows", { transcriptEnabled: false });
      // Non-vacuity: there must genuinely be no row under the arriving generation, or this is
      // asserting nothing. Generation 1 is the segment the destination member owns.
      const rows = await messagesOf(callId);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.filter((row) => row.handoffGeneration === 1)).toHaveLength(0);

      const selection = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(selection.member.memberName).toBe("payments");
      expect(selection.mode).toBe("full");
    });
  });

  // ---------------------------------------------------------------------------------------
  // Immutability of the admitted configuration.
  // ---------------------------------------------------------------------------------------

  describe.sequential("the admitted configuration is frozen", () => {
    it("ignores an edit to the final member's Assistant made after admission", async () => {
      const { callId, paymentsId } = await transferredCall("edited-after", { greeter: false, payments: true });
      expect((await resolution.resolveHistorySelection({ orgId: primary.orgId, callId })).mode).toBe("full");

      const current = await inject({
        method: "GET", url: `/dashboard/v1/assistants/${paymentsId}`, headers: { cookie: primary.cookie },
      });
      expect(current.statusCode).toBe(200);
      const flipped = await inject({
        method: "PATCH", url: `/dashboard/v1/assistants/${paymentsId}/advanced`,
        headers: { cookie: primary.cookie, "if-match": current.headers.etag as string },
        payload: { fullMessageHistoryEnabled: false },
      });
      expect(flipped.statusCode).toBe(200);
      // Non-vacuity: the live Assistant genuinely changed.
      expect(json<any>(flipped).advanced.fullMessageHistoryEnabled).toBe(false);
      const republished = await inject({
        method: "POST", url: `/dashboard/v1/assistants/${paymentsId}/publish`,
        headers: { cookie: primary.cookie, "if-match": flipped.headers.etag as string }, payload: {},
      });
      expect(republished.statusCode).toBe(200);

      // The finished Call still answers with what it was ADMITTED with.
      expect((await resolution.resolveHistorySelection({ orgId: primary.orgId, callId })).mode).toBe("full");
    });

    it("ignores the final member being removed from the Squad after admission", async () => {
      const { callId, squadId } = await transferredCall("deleted-after", { greeter: false, payments: true });
      expect((await resolution.resolveHistorySelection({ orgId: primary.orgId, callId })).mode).toBe("full");

      await db.db.delete(squadMembers).where(and(
        eq(squadMembers.orgId, primary.orgId),
        eq(squadMembers.squadId, squadId),
        eq(squadMembers.memberName, "payments"),
      ));
      // Non-vacuity: the saved Squad genuinely lost the member.
      const remaining = await db.db.select().from(squadMembers).where(eq(squadMembers.squadId, squadId));
      expect(remaining.map((row) => row.memberName)).toEqual(["greeter"]);

      const selection = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(selection.mode).toBe("full");
      expect(selection.member.memberName).toBe("payments");
    });

    it("will not let a Squad with admitted Calls be deleted out from under them", async () => {
      const { callId, squadId } = await transferredCall("squad-deleted", { greeter: false, payments: true });
      await db.db.delete(squadMembers).where(eq(squadMembers.squadId, squadId));

      /**
       * The frozen resolution holds a RESTRICT reference to the Squad, so a Call's admitted
       * configuration cannot be destroyed by deleting what it was admitted against. Discovered
       * here: the original form of this test assumed the deletion would succeed and that the
       * resolver would survive it. The database makes the premise unrepresentable, which is a
       * stronger guarantee than the one the test set out to prove.
       */
      await expect(db.db.delete(squads).where(eq(squads.id, squadId))).rejects.toThrow();
      expect(await db.db.select().from(squads).where(eq(squads.id, squadId))).toHaveLength(1);

      // And the Call still resolves from its own frozen graph, with the members gone.
      const selection = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(selection.mode).toBe("full");
      expect(selection.member.memberName).toBe("payments");
    });

    it("never lets an execution attempt change the resolved member or mode", async () => {
      const { callId, claim } = await transferredCall("attempts", {
        greeter: false, payments: true, priorAttempts: 2,
      });
      // Non-vacuity: this Call really did reach a later attempt.
      expect(claim.attempt).toBeGreaterThan(1);
      const before = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(before.member.memberName).toBe("payments");
      expect(before.mode).toBe("full");

      const rows = await messagesOf(callId);
      expect(rows.length).toBeGreaterThan(0);
      // A planted row from an unrelated attempt must not shift member identity or the mode --
      // an attempt is internal ownership bookkeeping, never a conversation boundary.
      await db.db.insert(callArtifactMessages).values({
        id: `${rows[0]!.id}-planted`,
        orgId: primary.orgId,
        callId,
        artifactId: rows[0]!.artifactId,
        executionAttempt: claim.attempt + 5,
        sequence: 1,
        role: "user",
        content: "a later attempt said this",
        isError: false,
        memberName: "greeter",
        assistantVersionId: rows[0]!.assistantVersionId,
        handoffGeneration: 0,
        msFromStart: 10,
      });

      const after = await resolution.resolveHistorySelection({ orgId: primary.orgId, callId });
      expect(after.member.memberName).toBe("payments");
      expect(after.mode).toBe("full");

      /**
       * EVERY attempt's rows, not just the newest one's.
       *
       * Asserting only that the planted row is present is not a discriminator: under a
       * latest-attempt filter the planted row IS the latest, so it survives while the whole
       * earlier half of the Call is silently dropped and the assertion still passes. Found by
       * mutation 7, which this suite let through until the length check below was added.
       */
      const selected = await resolution.selectHistory({ orgId: primary.orgId, callId });
      expect(selected.map((row) => row.id)).toContain(`${rows[0]!.id}-planted`);
      expect(selected).toHaveLength(rows.length + 1);
      expect(selected.map((row) => row.id)).toEqual([...rows.map((row) => row.id), `${rows[0]!.id}-planted`]);
    });
  });

  // ---------------------------------------------------------------------------------------
  // Fail-closed behaviour -- B6 and B7.
  // ---------------------------------------------------------------------------------------

  describe.sequential("degraded structure fails closed", () => {
    it("refuses rather than falling back to the entry member when the destination is unknown", async () => {
      /**
       * CORRUPTED structural truth, deliberately -- not a supported product path.
       *
       * Two earlier drafts of this test got the fixture wrong in instructive ways. The first used
       * a saved Squad-to-Squad handoff, which Round C.4 closed: every statically reachable Squad
       * is now frozen, so its members ARE resolvable and the Call correctly no longer fails
       * closed. The second used a TRANSIENT Squad, whose members are genuinely unresolvable
       * today -- but that is a real freezing gap tracked as C.4D, and using it here would have
       * quietly institutionalised a missing feature as expected degradation.
       *
       * What this invariant is actually about is a structural record that names a final member
       * the Call's admitted configuration cannot describe. That is corruption, so the fixture
       * creates corruption: a completed boundary inserted directly, naming a member no frozen
       * node contains, which the runtime has no path to produce -- it only writes a boundary for
       * a transfer it actually performed, to a member it actually resolved.
       *
       * Falling back to the entry member here would answer with the greeter's value for a Call
       * whose final member demonstrably was not the greeter.
       */
      const squad = await historySquad("corrupt-destination", { greeter: true, payments: false });
      const live = await runTransfer({
        squadId: squad.squadId, workerId: "worker-corrupt-destination", replies: [settled],
      });
      // No real handoff happened, so the boundary below is the ONLY structural claim on record.
      expect(await db.db.select().from(callHandoffBoundaries)
        .where(eq(callHandoffBoundaries.callId, live.callId))).toHaveLength(0);

      const rows = await messagesOf(live.callId);
      const boundaryId = `hb_corrupt_${live.callId}`;
      /**
       * The boundary carries a real arrival, and the arrival is what names the impossible
       * member.
       *
       * Without one this Call -- admitted under arrival semantics -- would fail earlier and for
       * a different reason: a completed transfer with no arrival at all is a gap in the record,
       * which is a coarser fault than the one this test is about. Attaching the arrival makes
       * the failure specifically "the record names a member this Call's configuration cannot
       * describe", which is the invariant being pinned.
       */
      const corruptArrival = await arrivals.freeze(live.authority, {
        orgId: primary.orgId, callId: live.callId, sourceHandoffGeneration: 0,
        toolCallId: "tc-corrupt", origin: "admitted", destinationKind: "squad",
        sourceMemberName: "greeter",
        frozenInputs: {
          resolvedMemberName: "a-member-this-Call-never-admitted",
          resolvedSquadNodeKey: squad.squadId,
        },
      });
      await db.db.insert(callHandoffBoundaries).values({
        id: boundaryId,
        orgId: primary.orgId,
        callId: live.callId,
        state: "completed",
        handoffNumber: 1,
        fromMemberName: "greeter",
        toMemberName: "a-member-this-Call-never-admitted",
        contextPlanType: "last-n",
        contextPlanSafeParameters: {},
        outgoingGenerationLastCommitOrdinal: rows.length,
        boundaryExecutionAttempt: live.claim.attempt,
        arrivalId: corruptArrival.id,
      });
      // Paired in the same shape a real transfer writes, so the failure below is specifically
      // "this member cannot be resolved" and not the integrity check firing first.
      await db.db.insert(callArtifactContextSnapshots).values({
        id: `cs_corrupt_${live.callId}`,
        orgId: primary.orgId,
        callId: live.callId,
        handoffBoundaryId: boundaryId,
        handoffGeneration: 1,
      });
      expect(await selector.checkIntegrity({ orgId: primary.orgId, callId: live.callId }))
        .toEqual({ valid: true });

      await expect(resolution.resolveHistorySelection({ orgId: primary.orgId, callId: live.callId }))
        .rejects.toBeInstanceOf(FinalActiveMemberUnresolvedError);
      await expect(resolution.selectHistory({ orgId: primary.orgId, callId: live.callId }))
        .rejects.toBeInstanceOf(FinalActiveMemberUnresolvedError);
    });

    it("refuses when a prepared boundary leaves the final member ambiguous", async () => {
      /**
       * Produced the way a crash produces it -- the completion write fails after the transfer
       * has already happened -- rather than by editing the row, which the
       * `call_handoff_boundaries_terminal_chk` trigger correctly refuses.
       */
      const { callId, boundaries } = await transferredCall("prepared-boundary", {
        greeter: true, payments: false,
        contextHistory: {
          prepare: (structure) => snapshots.prepare(structure),
          async complete() { throw new Error("connection terminated unexpectedly"); },
        },
      });
      expect(boundaries.map((row) => row.state)).toEqual(["prepared"]);

      // A prepared row means nothing ever proved the transfer linearized, so "who was final"
      // has no answer -- and answering `greeter` would silently be one of the two candidates.
      await expect(resolution.resolveHistorySelection({ orgId: primary.orgId, callId }))
        .rejects.toBeInstanceOf(HistoryDegradedError);
    });

    it("refuses a Call whose completed boundaries are not contiguous", async () => {
      const { callId, boundaries } = await transferredCall("boundary-gap", {
        greeter: true, payments: false, returnTool: true,
        replies: [toPayments("Passing you across."), toGreeter("Sending you back."), settled],
      });
      expect(boundaries).toHaveLength(2);
      await db.db.delete(callHandoffBoundaries).where(eq(callHandoffBoundaries.id, boundaries[0]!.id));

      await expect(resolution.resolveHistorySelection({ orgId: primary.orgId, callId }))
        .rejects.toBeInstanceOf(HistoryDegradedError);
    });

    it("refuses even when the resolved mode would have been full history", async () => {
      /**
       * The one that separates this service from the raw selectors.
       *
       * `selectFullHistory` asks nothing of the structural record and stays readable while it
       * is damaged -- Round 4D.1 pins that deliberately. But CHOOSING full history requires
       * knowing which member was final, and that answer comes from the damaged record. So the
       * resolution boundary is strictly stricter than the selector it would have called.
       */
      const { callId, boundaries } = await transferredCall("degraded-would-be-full", {
        greeter: false, payments: true,
      });
      expect((await resolution.resolveHistorySelection({ orgId: primary.orgId, callId })).mode).toBe("full");

      await db.db.execute(sql`DELETE FROM call_artifact_context_snapshots WHERE call_id = ${callId}`);
      expect(await selector.checkIntegrity({ orgId: primary.orgId, callId }))
        .toEqual({ valid: false, reason: "missing_snapshot" });

      await expect(resolution.selectHistory({ orgId: primary.orgId, callId }))
        .rejects.toBeInstanceOf(HistoryDegradedError);
      // The raw 4D.1 selector is untouched by this stricter rule.
      expect((await selector.selectFullHistory({ orgId: primary.orgId, callId })).length).toBeGreaterThan(0);
    });

    it("never turns a degraded FINAL-context Call into a full-history answer", async () => {
      /**
       * The mirror of the test above, and the one that pins the wrong DIRECTION of failure.
       *
       * Added because mutation 8 -- wrapping `selectFinalContext` in a fallback to
       * `selectFullHistory` -- produced ZERO failures. It was unreachable: `selectHistory`
       * resolves (and fails closed) before it ever calls a selector, so the fallback was dead
       * code. Nothing, however, pinned the COMPOUND regression of removing that up-front check
       * AND adding the fallback, which is the shape the real defect would take. This test fails
       * under that pair, because it is the only one where the resolved mode is `final`, the
       * structure is degraded, and full history is a strictly larger, wrong answer.
       */
      const { callId } = await transferredCall("degraded-would-be-final", {
        greeter: true, payments: false,
      });
      expect((await resolution.resolveHistorySelection({ orgId: primary.orgId, callId })).mode).toBe("final");

      await db.db.execute(sql`DELETE FROM call_artifact_context_snapshots WHERE call_id = ${callId}`);
      expect(await selector.checkIntegrity({ orgId: primary.orgId, callId }))
        .toEqual({ valid: false, reason: "missing_snapshot" });

      // Falling back here would hand the caller the whole cross-member conversation for a Call
      // whose final member asked for exactly the opposite.
      await expect(resolution.selectHistory({ orgId: primary.orgId, callId }))
        .rejects.toBeInstanceOf(HistoryDegradedError);
      await expect(resolution.resolveHistorySelection({ orgId: primary.orgId, callId }))
        .rejects.toBeInstanceOf(HistoryDegradedError);
    });

    it("refuses a standalone Call carrying a completed handoff it could not have made", async () => {
      const assistantId = await publishedAssistant("Impossible handoff", { fullMessageHistoryEnabled: false });
      const { callId } = await runStandalone({
        assistantId, workerId: "worker-impossible", utterances: ["Hello"], replies: ["Hi"],
      });
      const rows = await messagesOf(callId);
      await db.db.insert(callHandoffBoundaries).values({
        id: `hb_impossible_${callId}`,
        orgId: primary.orgId,
        callId,
        state: "completed",
        handoffNumber: 1,
        fromMemberName: "greeter",
        toMemberName: "payments",
        contextPlanType: "full",
        contextPlanSafeParameters: {},
        outgoingGenerationLastCommitOrdinal: rows.length,
        boundaryExecutionAttempt: 1,
      });

      // A non-Squad Call has nowhere to hand off within. The structural record and the admitted
      // resolution now describe two different Calls, so neither can name the final member.
      await expect(resolution.resolveHistorySelection({ orgId: primary.orgId, callId }))
        .rejects.toBeInstanceOf(HistoryDegradedError);
    });

    it("refuses a Call with no durable admitted resolution at all", async () => {
      /**
       * `call_runtime_resolutions` rows cannot be deleted -- `reject_call_dispatch_history_delete`
       * makes durable dispatch history permanent, which is why the original form of this test
       * (delete the row, then resolve) was rejected outright. An id carrying no resolution is
       * the representable version of the same question.
       */
      await expect(resolution.resolveHistorySelection({
        orgId: primary.orgId, callId: "call_never_admitted_0000000000",
      })).rejects.toThrow();
    });

    it("never answers for another organization's Call", async () => {
      const { callId } = await transferredCall("tenant", { greeter: false, payments: true });
      const outsider = await signup("history-outsider@example.com", "History Outsider Org");
      await expect(resolution.resolveHistorySelection({ orgId: outsider.orgId, callId })).rejects.toThrow();
    });
  });

  // ---------------------------------------------------------------------------------------
  // The invariant member-name lookup depends on -- B5.
  // ---------------------------------------------------------------------------------------

  describe.sequential("member identity", () => {
    it("refuses to admit a Squad with two members under one name", async () => {
      const first = await publishedAssistant("Duplicate name first", {});
      const second = await publishedAssistant("Duplicate name second", {});
      const response = await inject({
        method: "POST", url: "/dashboard/v1/squads", headers: { cookie: primary.cookie },
        payload: {
          name: "Duplicate member names",
          entryMemberName: "agent",
          members: [
            { assistantId: first, memberName: "agent" },
            { assistantId: second, memberName: "agent" },
          ],
        },
      });
      /**
       * This is the invariant that makes resolving the final member BY NAME safe. If a Squad
       * could ever be admitted with two members called `agent`, `graph.members.find(...)` would
       * silently return whichever came first and could read the wrong member's policy.
       */
      expect(response.statusCode).toBe(422);
    });
  });
});
