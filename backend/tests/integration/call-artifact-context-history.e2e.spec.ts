import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, asc, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { Errors } from "../../src/common/errors/api-error.js";
import {
  callArtifactContextSnapshotMessages, callArtifactContextSnapshots, callArtifactMessages,
  callHandoffBoundaries, callRuntimeResolutions, runtimeSessions,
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
import type { RuntimeContextMessage } from "../../src/modules/runtime/runtime-adapters.js";
import type { RuntimeExecutionAuthority } from "../../src/modules/runtime/runtime-execution-fence.js";
import {
  ArtifactHistorySelectorService,
  HistoryDegradedError,
} from "../../src/modules/runtime/context-history/artifact-history-selector.service.js";
import {
  resolveFullMessageHistoryEffective,
} from "../../src/modules/runtime/context-history/full-message-history-policy.js";
import {
  ContextSnapshotService,
  type CompleteHandoffStructureInput,
  type PrepareHandoffStructureInput,
} from "../../src/modules/runtime/context-history/context-snapshot.service.js";
import type {
  RuntimeContextHistorySink,
} from "../../src/modules/runtime/context-history/runtime-context-history-sink.js";
import {
  deriveContextSnapshotId, deriveHandoffBoundaryId,
} from "../../src/modules/runtime/context-history/context-history-identity.js";
import { TranscriptCaptureService } from "../../src/modules/runtime/transcript/transcript-capture.service.js";
import { deriveArtifactMessageId } from "../../src/modules/runtime/transcript/transcript-identity.js";
import { deriveEffectiveTranscriptPlan } from "../../src/modules/runtime/transcript/transcript-plan.js";
import { sessionHarness } from "../helpers/runtime-session-harness.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Artifact message history across Squad handoffs, against real PostgreSQL.
 *
 * Real schema and triggers, real Call admission, the real frozen resolution, the REAL
 * RuntimeSession and its real commit boundary, and the real capture producer.
 *
 * The invariant this suite exists to protect: a Call's history can be read either as everything
 * that was ever said or as the exact context the model actually held at the end, and neither
 * reading may resurrect content the capture policy suppressed.
 */

const PASSWORD = "correct-horse-battery-staple";
/**
 * The Assistant greets first by default, so every conversation opens with a spoken assistant
 * turn. It is a real thing the caller heard, so it is captured like any other message.
 */
const GREETING = "Hello, how can I help you today?";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

/**
 * The session's own identity envelopes.
 *
 * Reached directly because the identity minted at the commit boundary deliberately has no
 * public accessor: `history()` unwraps to the provider-facing message, which is exactly the
 * property the model-request assertions depend on. The join Round 4D.1 is built on is only
 * sound if the in-memory id and the durable row id are the SAME string, so a test has to be
 * able to see the in-memory one.
 */
function envelopesOf(session: RuntimeSession): readonly RuntimeContextMessage[] {
  return (session as unknown as { messages: readonly RuntimeContextMessage[] }).messages;
}

/**
 * The member currently holding the call.
 *
 * Private for the same reason `messages` is -- it is runtime state, not an artifact -- but it is
 * the only place the claim "the caller was NOT transferred" can actually be falsified, so the
 * ownership tests read it directly rather than inferring it from what happened to be captured.
 */
function activeMemberOf(session: RuntimeSession): string {
  return (session as unknown as { activeMemberName: string }).activeMemberName;
}

/** Who a fixture Call belongs to. Threaded explicitly so a second organization is expressible. */
type Owner = { cookie: string; orgId: string };

type PgDiagnostic = { code?: unknown; constraintName?: unknown; message?: unknown };

/**
 * The driver wraps a database error, so asserting on the outermost message alone would pass for
 * the wrong failure. Walk the cause chain and compare SQLSTATE and constraint metadata instead.
 */
function pgDiagnostics(error: unknown): PgDiagnostic[] {
  const seen = new Set<unknown>();
  const diagnostics: PgDiagnostic[] = [];
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const value = current as Record<string, unknown>;
    diagnostics.push({
      code: value.code,
      constraintName: value.constraint_name ?? value.constraint,
      message: value.message,
    });
    current = value.cause;
  }
  return diagnostics;
}

async function expectPgFailure(
  operation: PromiseLike<unknown>, code: string, constraintName: string,
): Promise<void> {
  let received: unknown;
  let succeeded = false;
  try {
    await operation;
    succeeded = true;
  } catch (error) {
    received = error;
  }
  expect(succeeded, `Expected PostgreSQL ${code}/${constraintName}, but the statement succeeded`).toBe(false);
  const diagnostics = pgDiagnostics(received);
  const rendered = JSON.stringify(diagnostics, null, 2);
  expect(diagnostics.some((item) => item.code === code), `Expected ${code}; received ${rendered}`).toBe(true);
  expect(
    diagnostics.some((item) => item.constraintName === constraintName),
    `Expected constraint ${constraintName}; received ${rendered}`,
  ).toBe(true);
}

class FakeRoomAdapter implements RuntimeRoomAdapter {
  readonly provider = "livekit" as const;
  readonly serverUrl = "wss://runtime.test.invalid";
  private dispatches = 0;
  async ensureRoom(_input: EnsureRuntimeRoomInput): Promise<void> {}
  async ensureAgentDispatch(_input: EnsureRuntimeAgentDispatchInput): Promise<{ dispatchId: string }> {
    this.dispatches += 1;
    return { dispatchId: `AD_ch_${this.dispatches}` };
  }
  async mintParticipant(_input: MintRuntimeParticipantInput) {
    return { participantToken: "signed-token", expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(): Promise<void> {}
  async deleteRoom(): Promise<void> {}
}

describe.sequential("Call artifact context history", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let executions: RuntimeExecutionService;
  let provisioning: RuntimeProvisioningService;
  let transcripts: TranscriptCaptureService;
  let squadResolver: RuntimeSquadResolutionService;
  let snapshots: ContextSnapshotService;
  let selector: ArtifactHistorySelectorService;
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
    selector = app.get(ArtifactHistorySelectorService);
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));
    primary = await signup("context-history-owner@example.com", "Context History Org");
  });

  afterAll(async () => { await app?.close(); });

  async function publishedAssistant(name: string, transcriptPlan: {
    enabled: boolean; assistantName?: string; userName?: string; loggingEnabled?: boolean;
  }, owner: Owner = primary): Promise<string> {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: owner.cookie }, payload: { name },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);

    const advanced = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/advanced`,
      headers: { cookie: owner.cookie, "if-match": created.headers.etag as string },
      payload: {
        transcriptPlan: {
          enabled: transcriptPlan.enabled,
          assistantName: transcriptPlan.assistantName ?? "",
          userName: transcriptPlan.userName ?? "",
        },
        ...(transcriptPlan.loggingEnabled === undefined
          ? {}
          : { loggingEnabled: transcriptPlan.loggingEnabled }),
      },
    });
    expect(advanced.statusCode).toBe(200);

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

  /** A Call carried to a live, leased execution -- where a media worker starts a session. */
  async function liveCall(assistantId: string, workerId: string, owner: Owner) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: owner.cookie },
      payload: { transport: { type: "web" }, assistantId },
    });
    expect(created.statusCode).toBe(201);
    const call = json<any>(created);
    const session = await provisioning.provision(dispatchInput(call, owner));
    const claim = await executions.claim(session.id, workerId, `job-${workerId}`);
    return { call, session, claim };
  }

  /**
   * Everything a media worker does for transcripts, run for real: derive the admitted plan,
   * establish the artifact, bind a sink to this execution attempt, and drive the session.
   */
  async function runConversation(input: {
    assistantId: string;
    workerId: string;
    utterances: string[];
    replies?: string[];
    owner?: Owner;
  }) {
    const owner = input.owner ?? primary;
    const { call, claim } = await liveCall(input.assistantId, input.workerId, owner);
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: claim.admission.assistantVersionId,
      snapshot: claim.admission.snapshot,
    });
    const artifact = await transcripts.ensureArtifact({ orgId: owner.orgId, callId: call.id, plan });
    const sink = transcripts.createSink({
      orgId: owner.orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: claim.attempt,
    });

    const harness = sessionHarness({ replies: input.replies ?? [] });
    const session = new RuntimeSession(
      // The attempt is threaded through rather than defaulted, because it is part of every
      // committed message's logical identity and the sink above was bound to this same one.
      claim.admission, harness.adapters, undefined, undefined, undefined, sink, undefined, claim.attempt,
    );
    await session.start();
    for (const utterance of input.utterances) await harness.say(utterance);
    const history = session.history();
    await session.stop();
    return { call, claim, artifact, harness, plan, history, session, sink };
  }

  async function messagesOf(callId: string) {
    return db.db.select().from(callArtifactMessages)
      .where(eq(callArtifactMessages.callId, callId))
      .orderBy(asc(callArtifactMessages.executionAttempt), asc(callArtifactMessages.sequence));
  }

  /** Every structural row this Call produced, in the order the selectors will read them. */
  async function structureOf(callId: string) {
    const boundaries = await db.db.select().from(callHandoffBoundaries)
      .where(eq(callHandoffBoundaries.callId, callId))
      .orderBy(asc(callHandoffBoundaries.handoffNumber));
    const snapshotRows = await db.db.select().from(callArtifactContextSnapshots)
      .where(eq(callArtifactContextSnapshots.callId, callId))
      .orderBy(asc(callArtifactContextSnapshots.handoffGeneration));
    const membership = await db.db.select().from(callArtifactContextSnapshotMessages)
      .where(eq(callArtifactContextSnapshotMessages.callId, callId))
      .orderBy(asc(callArtifactContextSnapshotMessages.snapshotId), asc(callArtifactContextSnapshotMessages.ordinal));
    return { boundaries, snapshots: snapshotRows, membership };
  }

  it("stamps a default handoff generation of 0 on captured messages", async () => {
    const assistantId = await publishedAssistant("Context history baseline", { enabled: true });
    const { call } = await runConversation({
      assistantId, workerId: "worker-generation-default",
      utterances: ["Hello there"], replies: ["Hi, how can I help?"],
    });

    // A single-member Call never hands off, so every row belongs to the opening segment. The
    // stamp has to be present and 0 rather than absent: the final-context selector reads it
    // unconditionally, and a NULL there would silently exclude a message the model did hold.
    const rows = await messagesOf(call.id);
    expect(rows.map((row) => row.content)).toEqual([GREETING, "Hello there", "Hi, how can I help?"]);
    const [row] = rows;
    expect(row?.handoffGeneration).toBe(0);
    expect(rows.every((entry) => entry.handoffGeneration === 0)).toBe(true);
  });

  /**
   * The structural tables, probed the way an attacker or a buggy service would reach them:
   * direct SQL, with every line of application code bypassed.
   *
   * The claim under test is not "the service writes consistent rows". It is that an
   * INCONSISTENT row is unrepresentable -- so a future service, a migration script, or a
   * console session cannot produce a context snapshot that mixes two Calls or two
   * organizations, no matter what it intends.
   */
  describe.sequential("structural handoff and context membership tables", () => {
    const boundaryId = "chb_fixture_first_handoff";
    const snapshotId = "ccs_fixture_first_handoff";
    let ownCall = "";
    let siblingCall = "";
    let foreignCall = "";
    let ownMessageId = "";
    let otherOwnMessageId = "";
    let siblingMessageId = "";
    let foreignMessageId = "";
    let foreign: Owner;

    beforeAll(async () => {
      const assistantId = await publishedAssistant("Context history structure", { enabled: true });
      const own = await runConversation({
        assistantId, workerId: "worker-structure-own",
        utterances: ["Book me a table"], replies: ["Certainly."],
      });
      const sibling = await runConversation({
        assistantId, workerId: "worker-structure-sibling",
        utterances: ["A different Call entirely"], replies: ["Understood."],
      });

      foreign = await signup("context-history-foreign@example.com", "Foreign Context Org");
      const foreignAssistant = await publishedAssistant("Foreign structure", { enabled: true }, foreign);
      const other = await runConversation({
        assistantId: foreignAssistant, workerId: "worker-structure-foreign",
        utterances: ["Another organization"], replies: ["Understood."], owner: foreign,
      });

      ownCall = own.call.id;
      siblingCall = sibling.call.id;
      foreignCall = other.call.id;
      const ownMessages = await messagesOf(ownCall);
      ownMessageId = ownMessages[0]!.id;
      otherOwnMessageId = ownMessages[1]!.id;
      siblingMessageId = (await messagesOf(siblingCall))[0]!.id;
      foreignMessageId = (await messagesOf(foreignCall))[0]!.id;

      await db.db.execute(sql`
        INSERT INTO call_handoff_boundaries (
          id, org_id, call_id, state, handoff_number, from_member_name, to_member_name,
          context_plan_type, context_plan_safe_parameters,
          outgoing_generation_last_commit_ordinal, boundary_execution_attempt
        ) VALUES (
          ${boundaryId}, ${primary.orgId}, ${ownCall}, 'prepared', 1, 'Concierge', 'Payments',
          'last-n', ${'{"lastMessageCount":2}'}::jsonb, 3, 1
        )
      `);
      await db.db.execute(sql`
        INSERT INTO call_artifact_context_snapshots (id, org_id, call_id, handoff_boundary_id, handoff_generation)
        VALUES (${snapshotId}, ${primary.orgId}, ${ownCall}, ${boundaryId}, 1)
      `);
    });

    /** The invariant has to be non-vacuous: a legitimate reference must still be accepted. */
    it("accepts membership referencing a message from the snapshot's own Call", async () => {
      await db.db.execute(sql`
        INSERT INTO call_artifact_context_snapshot_messages (org_id, call_id, snapshot_id, artifact_message_id, ordinal)
        VALUES (${primary.orgId}, ${ownCall}, ${snapshotId}, ${ownMessageId}, 1)
      `);
      const rows = await db.db.execute(sql`
        SELECT artifact_message_id FROM call_artifact_context_snapshot_messages WHERE snapshot_id = ${snapshotId}
      `);
      expect([...rows].map((row: any) => row.artifact_message_id)).toEqual([ownMessageId]);
    });

    it("refuses membership whose Call disagrees with its snapshot's Call", async () => {
      // Every individual value here exists. Only the COMBINATION is a lie, and the composite
      // key is what makes the combination unreachable.
      await expectPgFailure(db.db.execute(sql`
        INSERT INTO call_artifact_context_snapshot_messages (org_id, call_id, snapshot_id, artifact_message_id, ordinal)
        VALUES (${primary.orgId}, ${siblingCall}, ${snapshotId}, ${siblingMessageId}, 2)
      `), "23503", "call_artifact_context_snapshot_messages_snapshot_fk");
    });

    it("refuses a reference to a message belonging to another Call", async () => {
      await expectPgFailure(db.db.execute(sql`
        INSERT INTO call_artifact_context_snapshot_messages (org_id, call_id, snapshot_id, artifact_message_id, ordinal)
        VALUES (${primary.orgId}, ${ownCall}, ${snapshotId}, ${siblingMessageId}, 3)
      `), "23503", "call_artifact_context_snapshot_messages_message_fk");
    });

    it("refuses a reference across organizations from either direction", async () => {
      // Claiming the snapshot's organization cannot reach the other organization's message...
      await expectPgFailure(db.db.execute(sql`
        INSERT INTO call_artifact_context_snapshot_messages (org_id, call_id, snapshot_id, artifact_message_id, ordinal)
        VALUES (${primary.orgId}, ${ownCall}, ${snapshotId}, ${foreignMessageId}, 4)
      `), "23503", "call_artifact_context_snapshot_messages_message_fk");

      // ...and claiming the message's organization cannot reach the snapshot.
      await expectPgFailure(db.db.execute(sql`
        INSERT INTO call_artifact_context_snapshot_messages (org_id, call_id, snapshot_id, artifact_message_id, ordinal)
        VALUES (${foreign.orgId}, ${foreignCall}, ${snapshotId}, ${foreignMessageId}, 5)
      `), "23503", "call_artifact_context_snapshot_messages_snapshot_fk");
    });

    it("refuses a second membership row at an ordinal the snapshot already used", async () => {
      await expectPgFailure(db.db.execute(sql`
        INSERT INTO call_artifact_context_snapshot_messages (org_id, call_id, snapshot_id, artifact_message_id, ordinal)
        VALUES (${primary.orgId}, ${ownCall}, ${snapshotId}, ${otherOwnMessageId}, 1)
      `), "23505", "call_artifact_context_snapshot_messages_pkey");
    });

    it("refuses the same message twice within one snapshot", async () => {
      await expectPgFailure(db.db.execute(sql`
        INSERT INTO call_artifact_context_snapshot_messages (org_id, call_id, snapshot_id, artifact_message_id, ordinal)
        VALUES (${primary.orgId}, ${ownCall}, ${snapshotId}, ${ownMessageId}, 6)
      `), "23505", "call_artifact_context_snapshot_messages_message_uidx");
    });

    it("refuses membership edits outright", async () => {
      await expectPgFailure(db.db.execute(sql`
        UPDATE call_artifact_context_snapshot_messages SET ordinal = 9 WHERE snapshot_id = ${snapshotId}
      `), "23514", "call_artifact_context_snapshot_messages_append_only_chk");
      await expectPgFailure(db.db.execute(sql`
        UPDATE call_artifact_context_snapshot_messages
        SET artifact_message_id = ${otherOwnMessageId} WHERE snapshot_id = ${snapshotId}
      `), "23514", "call_artifact_context_snapshot_messages_append_only_chk");
    });

    it("refuses a context plan type the runtime cannot produce", async () => {
      await expectPgFailure(db.db.execute(sql`
        INSERT INTO call_handoff_boundaries (
          id, org_id, call_id, handoff_number, context_plan_type, boundary_execution_attempt
        ) VALUES ('chb_fixture_bad_plan', ${primary.orgId}, ${ownCall}, 2, 'everything-ever', 1)
      `), "23514", "call_handoff_boundaries_plan_type_chk");
    });

    it("refuses a boundary state outside the two-state lifecycle", async () => {
      await expectPgFailure(db.db.execute(sql`
        INSERT INTO call_handoff_boundaries (
          id, org_id, call_id, state, handoff_number, context_plan_type, boundary_execution_attempt
        ) VALUES ('chb_fixture_bad_state', ${primary.orgId}, ${ownCall}, 'reconciled', 3, 'full', 1)
      `), "23514", "call_handoff_boundaries_state_chk");
    });

    it("freezes a boundary's provenance and refuses to reopen it once completed", async () => {
      // The one legal mutation. Everything after this must be refused.
      await db.db.execute(sql`
        UPDATE call_handoff_boundaries SET state = 'completed' WHERE id = ${boundaryId}
      `);
      const completed = await db.db.execute(sql`
        SELECT state FROM call_handoff_boundaries WHERE id = ${boundaryId}
      `);
      expect([...completed].map((row: any) => row.state)).toEqual(["completed"]);

      // A completed boundary is evidence the runtime transition linearized. Nothing may take
      // that back -- a reopened boundary would let a later process re-run a handoff that the
      // artifact already reports as having happened.
      await expectPgFailure(db.db.execute(sql`
        UPDATE call_handoff_boundaries SET state = 'prepared' WHERE id = ${boundaryId}
      `), "23514", "call_handoff_boundaries_terminal_chk");

      for (const mutation of [
        sql`UPDATE call_handoff_boundaries SET to_member_name = 'Someone Else' WHERE id = ${boundaryId}`,
        sql`UPDATE call_handoff_boundaries SET from_member_name = NULL WHERE id = ${boundaryId}`,
        sql`UPDATE call_handoff_boundaries SET context_plan_type = 'full' WHERE id = ${boundaryId}`,
        sql`UPDATE call_handoff_boundaries SET context_plan_safe_parameters = ${'{"lastMessageCount":99}'}::jsonb WHERE id = ${boundaryId}`,
        sql`UPDATE call_handoff_boundaries SET handoff_number = 7 WHERE id = ${boundaryId}`,
        sql`UPDATE call_handoff_boundaries SET boundary_execution_attempt = 2 WHERE id = ${boundaryId}`,
        sql`UPDATE call_handoff_boundaries SET outgoing_generation_last_commit_ordinal = 99 WHERE id = ${boundaryId}`,
        sql`UPDATE call_handoff_boundaries SET call_id = ${siblingCall} WHERE id = ${boundaryId}`,
        sql`UPDATE call_handoff_boundaries SET org_id = ${foreign.orgId} WHERE id = ${boundaryId}`,
      ]) {
        await expectPgFailure(
          db.db.execute(mutation), "23514", "call_handoff_boundaries_immutable_chk",
        );
      }
    });
  });

  /**
   * Generation and identity, stamped at the REAL commit boundary of an A -> B Squad handoff.
   *
   * The transcript suite's Squad fixture deliberately makes the arriving member private, which
   * leaves generation 1 with no durable rows at all. Generation stamping needs the opposite
   * fixture: both segments retained, so the boundary between them is observable in the table
   * rather than inferred from an absence.
   */
  describe.sequential("generation and identity at the commit boundary", () => {
    const FAREWELL = "One moment, connecting you to payments.";
    const ARRIVAL = "Payments here, what can I settle for you?";
    const TOOL_TURN = "Let me pass you across.";

    let squadCallId = "";
    let squadRequests: ReadonlyArray<{ messages: readonly unknown[] }> = [];
    let squadSpoken: readonly string[] = [];

    beforeAll(async () => {
      const greeterId = await publishedAssistant("Generation concierge", {
        enabled: true, assistantName: "Concierge", userName: "Guest",
      });
      const paymentsId = await publishedAssistant("Generation payments", {
        enabled: true, assistantName: "Payments", userName: "Guest",
      });

      const squad = await inject({
        method: "POST", url: "/dashboard/v1/squads", headers: { cookie: primary.cookie },
        payload: {
          name: "Generation stamping squad",
          entryMemberName: "greeter",
          members: [
            {
              assistantId: greeterId, memberName: "greeter",
              handoffTools: [{
                name: "handoff_to_payments",
                destinations: [{ kind: "member", toMemberName: "payments" }],
                // The request-start line is spoken while the outgoing member still holds the
                // call; the request-complete hint is handed to the arriving member after the
                // transfer. Only the second reaches the commit boundary today -- see the
                // assertions below, which pin both halves of that.
                messages: [
                  { type: "request-start", variants: [{ contentMode: "custom", content: FAREWELL }] },
                  {
                    type: "request-complete", role: "system",
                    variants: [{ contentMode: "custom", content: ARRIVAL }],
                  },
                ],
              }],
            },
            { assistantId: paymentsId, memberName: "payments" },
          ],
        },
      });
      expect(squad.statusCode).toBe(201);

      const created = await inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie: primary.cookie },
        payload: { transport: { type: "web" }, squadId: json<any>(squad).id },
      });
      expect(created.statusCode).toBe(201);
      const call = json<any>(created);
      squadCallId = call.id as string;

      const [resolution] = await db.db.select().from(callRuntimeResolutions)
        .where(and(
          eq(callRuntimeResolutions.orgId, primary.orgId),
          eq(callRuntimeResolutions.callId, call.id),
        )).limit(1);
      const graph = await squadResolver.resolveAdmittedSquad(primary.orgId, {
        squadId: resolution!.squadId!,
        entryMemberName: resolution!.squadEntryMemberName!,
        overrides: resolution!.squadOverrides,
        policy: resolution!.squadPolicy,
        members: resolution!.squadMembers,
      });
      const entry = graph.members.find((member) => member.memberName === "greeter")!;
      const admission = {
        orgId: primary.orgId, callId: call.id, sessionId: "rts_generation_squad",
        assistantVersionId: resolution!.assistantVersionId,
        snapshot: entry.snapshot,
      };
      const plan = deriveEffectiveTranscriptPlan({
        assistantVersionId: admission.assistantVersionId, snapshot: admission.snapshot,
      });
      expect(plan.enabled).toBe(true);
      const artifact = await transcripts.ensureArtifact({ orgId: primary.orgId, callId: call.id, plan });
      const sink = transcripts.createSink({
        orgId: primary.orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: 1,
      });

      let handedOff = false;
      const harness = sessionHarness({
        replies: [
          () => ({
            text: TOOL_TURN,
            toolCalls: [{ callId: "c1", name: "handoff_to_payments", arguments: "{}" }],
          }),
          () => { handedOff = true; return { text: "Your balance is settled.", toolCalls: [] }; },
        ],
      });
      const session = new RuntimeSession(
        admission, harness.adapters, undefined,
        new RuntimeGraphDirectory(graph, primary.orgId, squadResolver), undefined, sink,
        undefined, 1,
      );
      await session.start();
      await harness.say("I need to pay my bill");
      await harness.say("Take the card on file");
      await session.stop();
      expect(handedOff).toBe(true);
      squadRequests = harness.modelRequests;
      squadSpoken = harness.spoken;
    });

    it("stamps the outgoing generation on the farewell and the arriving generation after transfer", async () => {
      const rows = await messagesOf(squadCallId);
      const generations = rows.map((row) => row.handoffGeneration);

      // Monotonic, starts at 0, and increments exactly once for one applied handoff.
      expect(generations.length).toBeGreaterThan(0);
      expect(generations[0]).toBe(0);
      expect(Math.max(...generations)).toBe(1);
      expect([...generations].sort((a, b) => a - b)).toEqual(generations);

      // THE discriminating pair. Both come out of ONE model turn at adjacent commit ordinals,
      // and they land on opposite sides of the transfer: the tool-call-bearing message is the
      // outgoing member asking to leave, the result is the arriving member already holding the
      // call. The attribution is the stamp read at commit time, never anything reconstructed
      // from row order afterwards.
      expect(rows.find((row) => row.role === "assistant" && (row.toolCalls?.length ?? 0) > 0))
        .toMatchObject({ memberName: "greeter", handoffGeneration: 0, content: "" });
      // The words the model put beside the handoff call are discarded: once ownership moved they
      // would be the source speaking in the destination's voice, so they are never spoken and
      // never recorded under either member.
      expect(rows.some((row) => row.content === TOOL_TURN)).toBe(false);
      expect(squadSpoken).not.toContain(TOOL_TURN);
      expect(rows.find((row) => row.role === "tool"))
        .toMatchObject({ memberName: "payments", handoffGeneration: 1 });

      // The arriving member's own completion hint, committed after the transfer.
      expect(rows.find((row) => row.content === ARRIVAL))
        .toMatchObject({ role: "system", memberName: "payments", handoffGeneration: 1 });

      // Stated as a whole-segment claim, so it cannot pass by accident on two lucky rows.
      expect(rows.filter((row) => row.memberName === "greeter").every((row) => row.handoffGeneration === 0))
        .toBe(true);
      expect(rows.filter((row) => row.memberName === "payments").every((row) => row.handoffGeneration === 1))
        .toBe(true);
      expect(rows.some((row) => row.memberName === "payments")).toBe(true);

      // The outgoing member's spoken farewell is real audio the caller heard, and it is
      // deliberately NOT committed: `performHandoff` speaks it with `record: false` because the
      // assistant turn carrying the handoff tool call is already in history. The frozen design
      // note describes it as a committed generation-G message; the runtime does not commit it
      // at all, so there is nothing for the stamp to get wrong. Pinned here so a later change
      // that starts recording it has to come back and decide its generation on purpose.
      expect(squadSpoken).toContain(FAREWELL);
      expect(rows.some((row) => row.content === FAREWELL)).toBe(false);
    });

    it("never puts a logical identity or a generation into a model request", () => {
      // The provider-facing wire type is deliberately free of Acalys persistence identifiers.
      // Asserted on the literal requests the adapter received, because that is the only place
      // the claim can actually be falsified.
      expect(squadRequests.length).toBeGreaterThan(0);
      const rendered = JSON.stringify(squadRequests);
      expect(rendered).not.toContain("logicalMessageId");
      expect(rendered).not.toContain("handoffGeneration");
      expect(rendered).not.toContain("cmsg_");
      expect(rendered).not.toContain("pending:");
      for (const request of squadRequests) {
        for (const message of request.messages) {
          expect(Object.keys(message as object).sort()).toEqual(
            Object.keys(message as object)
              .filter((key) => ["role", "content", "toolCalls", "toolCallId", "isError"].includes(key))
              .sort(),
          );
        }
      }
    });

    it("gives two identical utterances distinct identities, in memory and durably", async () => {
      /**
       * Identity is pinned to the commit ordinal, never to the text.
       *
       * "Okay." is an ordinary thing to say twice in one Call, and a content-derived identity
       * would silently collapse the second one into the first -- losing a real turn while
       * looking like successful deduplication. The same invariant 4B already protects for the
       * durable row now has to hold for the in-memory envelope as well, because Task 6's
       * membership join relies on the two being the SAME string.
       */
      const assistantId = await publishedAssistant("Repeated utterance", { enabled: true });
      const { call, claim, session } = await runConversation({
        assistantId, workerId: "worker-repeated-utterance",
        utterances: ["Okay.", "Okay."], replies: ["Okay.", "Okay."],
      });

      const rows = await messagesOf(call.id);
      expect(rows.map((row) => row.content)).toEqual([GREETING, "Okay.", "Okay.", "Okay.", "Okay."]);
      expect(rows.map((row) => row.role)).toEqual(["assistant", "user", "assistant", "user", "assistant"]);

      const durableIds = rows.map((row) => row.id);
      expect(new Set(durableIds).size).toBe(durableIds.length);

      const memoryIds = envelopesOf(session).map((entry) => entry.logicalMessageId);
      expect(new Set(memoryIds).size).toBe(memoryIds.length);

      // The load-bearing claim: the id minted in memory IS the durable row's id. Task 6 joins
      // projected identities against captured rows with no lookup, which is only sound if these
      // are produced by one derivation rather than two that happen to agree.
      expect(memoryIds).toEqual(durableIds);
      expect(durableIds).toEqual(rows.map((row) => deriveArtifactMessageId({
        orgId: primary.orgId,
        callId: call.id,
        executionAttempt: claim.attempt,
        ordinal: row.sequence,
      })));
    });

    it("refuses a session that retains messages without a real execution attempt", async () => {
      const assistantId = await publishedAssistant("Attempt guard", { enabled: true });
      const { call, claim } = await liveCall(assistantId, "worker-attempt-guard", primary);
      const plan = deriveEffectiveTranscriptPlan({
        assistantVersionId: claim.admission.assistantVersionId,
        snapshot: claim.admission.snapshot,
      });
      const artifact = await transcripts.ensureArtifact({ orgId: primary.orgId, callId: call.id, plan });
      const sink = transcripts.createSink({
        orgId: primary.orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: claim.attempt,
      });
      const harness = sessionHarness({ replies: [] });

      // A session that retains has to agree with its producers about which attempt it is.
      // Accepting a bad one would mint identities under a different attempt than the sink
      // wrote rows under -- the same utterance recorded twice, or a collision across attempts.
      for (const attempt of [0, -1, 1.5, Number.NaN]) {
        expect(() => new RuntimeSession(
          claim.admission, harness.adapters, undefined, undefined, undefined, sink, undefined, attempt,
        )).toThrow(/execution attempt/i);
      }

      // Non-vacuous: a session with NO durable collaborator is still free to run without one.
      expect(() => new RuntimeSession(claim.admission, harness.adapters)).not.toThrow();
    });
  });

  /**
   * The write side of structural history, driven through the real service against real
   * PostgreSQL: prepare/complete, the live execution fence, and the write-time privacy filter.
   *
   * The claim under test is not "a happy-path handoff is recorded". It is that a RETRY cannot
   * rewrite what the destination member was shown, that a worker which no longer owns the Call
   * cannot write structural truth about it at all, and that a suppressed message leaves no
   * trace of any kind -- including the trace an ordinal gap would be.
   */
  describe.sequential("fenced structural persistence", () => {
    const SUPPRESSED_ID = "cmsg_neverpersisted000000";

    function authorityOf(
      claim: { admission: { sessionId: string }; attempt: number }, workerId: string,
    ): RuntimeExecutionAuthority {
      return {
        sessionId: claim.admission.sessionId,
        attempt: claim.attempt,
        workerId,
        jobId: `job-${workerId}`,
        leaseToken: (claim as unknown as { leaseToken: string }).leaseToken,
      };
    }

    /** A Call with real captured messages whose execution still holds a live, unexpired lease. */
    async function fixture(label: string) {
      const assistantId = await publishedAssistant(`Structural ${label}`, { enabled: true });
      const workerId = `worker-structural-${label}`;
      const { call, claim } = await runConversation({
        assistantId, workerId, utterances: ["First thing", "Second thing"],
        replies: ["Noted.", "Understood."],
      });
      const rows = await messagesOf(call.id);
      return {
        callId: call.id as string,
        claim,
        authority: authorityOf(claim, workerId),
        messageIds: rows.map((row) => row.id),
      };
    }

    function prepareInput(
      overrides: Partial<PrepareHandoffStructureInput>
        & Pick<PrepareHandoffStructureInput, "authority" | "callId" | "projectedMessageIds">,
    ): PrepareHandoffStructureInput {
      return {
        orgId: primary.orgId,
        handoffNumber: 1,
        executionAttempt: overrides.authority.attempt,
        fromMemberName: "Concierge",
        toMemberName: "Payments",
        contextPlanType: "last-n",
        contextPlanSafeParameters: { lastMessageCount: 2 },
        outgoingGenerationLastCommitOrdinal: 3,
        ...overrides,
      };
    }

    it("keeps only capture-allowed references, in the projected order, numbered from 1", async () => {
      const { callId, authority, messageIds } = await fixture("membership");

      // A suppressed identity is placed BETWEEN two retained ones, and the retained pair is
      // given in an order that is not their durable sequence. Both halves matter: the filter
      // must not renumber around the survivors' own ordering, and the gap the suppressed id
      // would leave must close completely.
      const projected = [messageIds[2]!, SUPPRESSED_ID, messageIds[0]!];
      const result = await snapshots.prepare(prepareInput({
        authority, callId, projectedMessageIds: projected,
      }));
      expect(result).toEqual({ boundaryId: deriveHandoffBoundaryId({
        orgId: primary.orgId, callId, handoffNumber: 1,
      }) });

      const { boundaries, snapshots: snapshotRows, membership } = await structureOf(callId);
      expect(membership.map((row) => row.artifactMessageId)).toEqual([messageIds[2], messageIds[0]]);
      expect(membership.map((row) => row.ordinal)).toEqual([1, 2]);
      expect(membership.every((row) => row.orgId === primary.orgId && row.callId === callId)).toBe(true);

      // References only. Nothing that could carry conversation content came along.
      expect(Object.keys(membership[0]!).sort())
        .toEqual(["artifactMessageId", "callId", "ordinal", "orgId", "snapshotId"]);
      expect(JSON.stringify(membership)).not.toContain("First thing");

      // The suppressed identity has no row of ANY kind -- not a placeholder, not a tombstone.
      expect(JSON.stringify({ boundaries, snapshotRows, membership })).not.toContain(SUPPRESSED_ID);

      expect(snapshotRows).toHaveLength(1);
      expect(snapshotRows[0]).toMatchObject({
        id: deriveContextSnapshotId({ orgId: primary.orgId, callId, handoffNumber: 1 }),
        handoffBoundaryId: boundaries[0]!.id,
        handoffGeneration: 1,
      });
    });

    it("leaves a prepared boundary prepared until completion is proven", async () => {
      const { callId, authority, messageIds } = await fixture("prepared-state");
      await snapshots.prepare(prepareInput({ authority, callId, projectedMessageIds: [messageIds[0]!] }));

      const { boundaries } = await structureOf(callId);
      expect(boundaries).toHaveLength(1);
      expect(boundaries[0]).toMatchObject({
        state: "prepared",
        handoffNumber: 1,
        fromMemberName: "Concierge",
        toMemberName: "Payments",
        contextPlanType: "last-n",
        outgoingGenerationLastCommitOrdinal: 3,
        boundaryExecutionAttempt: authority.attempt,
      });
    });

    it("is idempotent for an identical retry", async () => {
      const { callId, authority, messageIds } = await fixture("idempotent");
      const input = prepareInput({
        authority, callId, projectedMessageIds: [messageIds[0]!, SUPPRESSED_ID, messageIds[1]!],
      });

      const first = await snapshots.prepare(input);
      const before = JSON.stringify(await structureOf(callId));
      const second = await snapshots.prepare(input);
      const after = await structureOf(callId);

      expect(second).toEqual(first);
      expect(after.membership).toHaveLength(2);
      expect(JSON.stringify(after)).toBe(before);
    });

    it("refuses a retry that carries a different handoff", async () => {
      const { callId, authority, messageIds } = await fixture("conflict");
      const input = prepareInput({ authority, callId, projectedMessageIds: [messageIds[0]!] });
      await snapshots.prepare(input);
      const before = JSON.stringify(await structureOf(callId));

      // Every field the boundary freezes, one at a time. A single combined case would pass on
      // whichever comparison happens to be checked first.
      const divergences: Array<Partial<PrepareHandoffStructureInput>> = [
        { toMemberName: "SomeoneElse" },
        { fromMemberName: null },
        { contextPlanType: "full" },
        { contextPlanSafeParameters: { lastMessageCount: 99 } },
        { outgoingGenerationLastCommitOrdinal: 4 },
      ];
      for (const divergence of divergences) {
        await expect(snapshots.prepare({ ...input, ...divergence }))
          .rejects.toMatchObject({ code: "HANDOFF_BOUNDARY_CONFLICT" });
      }

      // The recorded attempt is not free-floating: it must be the preparing execution's own,
      // so a mismatch is refused before it can reach the comparison at all.
      await expect(snapshots.prepare({ ...input, executionAttempt: authority.attempt + 1 }))
        .rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      expect(JSON.stringify(await structureOf(callId))).toBe(before);
    });

    it("refuses a retry whose surviving membership differs and never extends the recorded one", async () => {
      const { callId, authority, messageIds } = await fixture("membership-conflict");
      const input = prepareInput({
        authority, callId, projectedMessageIds: [messageIds[0]!, messageIds[1]!],
      });
      await snapshots.prepare(input);
      const before = JSON.stringify(await structureOf(callId));

      // A late retry carrying MORE captured messages must not append them at higher ordinals.
      await expect(snapshots.prepare({
        ...input, projectedMessageIds: [...input.projectedMessageIds, messageIds[2]!],
      })).rejects.toMatchObject({ code: "HANDOFF_BOUNDARY_CONFLICT" });

      // Fewer, and reordered, are equally a different record.
      await expect(snapshots.prepare({ ...input, projectedMessageIds: [messageIds[0]!] }))
        .rejects.toMatchObject({ code: "HANDOFF_BOUNDARY_CONFLICT" });
      await expect(snapshots.prepare({ ...input, projectedMessageIds: [messageIds[1]!, messageIds[0]!] }))
        .rejects.toMatchObject({ code: "HANDOFF_BOUNDARY_CONFLICT" });

      expect(JSON.stringify(await structureOf(callId))).toBe(before);

      // A retry differing ONLY in identities nobody was permitted to capture produces the
      // byte-identical record, so it is honestly idempotent rather than a conflict. The raw
      // projection is deliberately never stored, so there is nothing else it could compare.
      await snapshots.prepare({ ...input, projectedMessageIds: [...input.projectedMessageIds, SUPPRESSED_ID] });
      expect(JSON.stringify(await structureOf(callId))).toBe(before);
    });

    it("converges two concurrent preparations onto exactly one record", async () => {
      const { callId, authority, messageIds } = await fixture("concurrent");
      const input = prepareInput({
        authority, callId, projectedMessageIds: [messageIds[0]!, messageIds[1]!, messageIds[2]!],
      });

      // Genuinely concurrent transactions against real PostgreSQL, not two sequential awaits.
      const [left, right] = await Promise.all([snapshots.prepare(input), snapshots.prepare(input)]);
      expect(left).toEqual(right);

      const { boundaries, snapshots: snapshotRows, membership } = await structureOf(callId);
      expect(boundaries).toHaveLength(1);
      expect(snapshotRows).toHaveLength(1);
      expect(membership.map((row) => row.ordinal)).toEqual([1, 2, 3]);
      expect(membership.map((row) => row.artifactMessageId)).toEqual(messageIds.slice(0, 3));
    });

    it("refuses preparation and completion from an execution that no longer owns the Call", async () => {
      const { callId, authority, messageIds } = await fixture("stale");
      const input = prepareInput({ authority, callId, projectedMessageIds: [messageIds[0]!] });

      // A well-formed but wrong lease token. Shape validation alone cannot tell it apart from
      // the real one; only the live row can, which is exactly what makes this discriminating.
      const forgedToken = { ...authority, leaseToken: "A".repeat(43) };
      // The owner's own token presented by a worker that never claimed this session.
      const forgedIdentity = { ...authority, workerId: "worker-impostor", jobId: "job-impostor" };

      for (const stale of [forgedToken, forgedIdentity]) {
        await expect(snapshots.prepare({ ...input, authority: stale }))
          .rejects.toMatchObject({ code: "RUNTIME_EXECUTION_LEASE_STALE" });
      }
      expect((await structureOf(callId)).boundaries).toHaveLength(0);

      await snapshots.prepare(input);
      for (const stale of [forgedToken, forgedIdentity]) {
        await expect(snapshots.complete({
          authority: stale, orgId: primary.orgId, callId, handoffNumber: 1,
        })).rejects.toMatchObject({ code: "RUNTIME_EXECUTION_LEASE_STALE" });
      }
      expect((await structureOf(callId)).boundaries[0]).toMatchObject({ state: "prepared" });
    });

    it("completes once for the preparing execution and stays terminal on an ambiguous retry", async () => {
      const { callId, authority, messageIds } = await fixture("complete");
      await snapshots.prepare(prepareInput({ authority, callId, projectedMessageIds: [messageIds[0]!] }));
      const completion = { authority, orgId: primary.orgId, callId, handoffNumber: 1 };

      await snapshots.complete(completion);
      const settled = await structureOf(callId);
      expect(settled.boundaries[0]).toMatchObject({ state: "completed" });

      // The caller of an ambiguous write cannot tell whether its update landed. Finding its own
      // boundary already terminal IS the answer, and the database trigger would refuse any
      // attempt to reopen it, so a retry must resolve rather than fight the trigger.
      await snapshots.complete(completion);
      await snapshots.complete(completion);
      const after = await structureOf(callId);
      expect(after.boundaries[0]).toMatchObject({ state: "completed" });
      expect(after.boundaries).toHaveLength(1);
      expect(after.membership).toHaveLength(1);
    });

    it("never lets a successor execution promote a boundary its predecessor prepared", async () => {
      const assistantId = await publishedAssistant("Structural takeover", { enabled: true });
      const created = await inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie: primary.cookie },
        payload: { transport: { type: "web" }, assistantId },
      });
      expect(created.statusCode).toBe(201);
      const call = json<any>(created);
      const session = await provisioning.provision(dispatchInput(call, primary));

      // The first worker prepares, then its lease expires without it ever terminalizing.
      const first = await executions.claim(session.id, "worker-takeover-one", "job-worker-takeover-one", { leaseMs: 10 });
      const firstAuthority: RuntimeExecutionAuthority = {
        sessionId: session.id, attempt: first.attempt,
        workerId: "worker-takeover-one", jobId: "job-worker-takeover-one", leaseToken: first.leaseToken,
      };
      await snapshots.prepare(prepareInput({
        authority: firstAuthority, callId: call.id, projectedMessageIds: [],
      }));
      await new Promise<void>((resolve) => { setTimeout(resolve, 40); });

      const second = await executions.claim(session.id, "worker-takeover-two", "job-worker-takeover-two");
      const secondAuthority: RuntimeExecutionAuthority = {
        sessionId: session.id, attempt: second.attempt,
        workerId: "worker-takeover-two", jobId: "job-worker-takeover-two", leaseToken: second.leaseToken,
      };

      // The displaced worker is refused outright: it no longer owns the Call.
      await expect(snapshots.complete({
        authority: firstAuthority, orgId: primary.orgId, callId: call.id, handoffNumber: 1,
      })).rejects.toMatchObject({ code: "RUNTIME_EXECUTION_LEASE_STALE" });

      // And the successor holds a perfectly live lease, which is precisely why the live fence
      // alone is not enough. It never ran this transfer, so it may not claim the transfer
      // linearized -- a prepared row whose owner died stays prepared permanently.
      await expect(snapshots.complete({
        authority: secondAuthority, orgId: primary.orgId, callId: call.id, handoffNumber: 1,
      })).rejects.toMatchObject({ code: "HANDOFF_BOUNDARY_EXECUTION_STALE" });

      const { boundaries } = await structureOf(call.id);
      expect(boundaries[0]).toMatchObject({ state: "prepared", boundaryExecutionAttempt: first.attempt });
      expect(await db.db.select({ id: runtimeSessions.id }).from(runtimeSessions)
        .where(eq(runtimeSessions.id, session.id))).toHaveLength(1);
    });

    it("persists only allowlisted context-plan parameters", async () => {
      const { callId, authority, messageIds } = await fixture("safe-parameters");

      await snapshots.prepare(prepareInput({
        authority, callId, handoffNumber: 1, projectedMessageIds: [messageIds[0]!],
        contextPlanSafeParameters: {
          lastMessageCount: 2,
          variableMode: "selected",
          includePreviousSystemPrompt: true,
          // Everything below is either conversation content or a channel for it, and none of
          // it may reach a durable column no matter how the caller labels it.
          selectedVariables: ["cardNumber", "medicalRecordId"],
          summaryPrompt: "Summarise the caller's card number.",
          previousSystemPrompt: "You are handling PAN 4111 1111 1111 1111.",
          messages: [{ role: "user", content: "My card is 4111 1111 1111 1111." }],
        },
      }));

      const first = (await structureOf(callId)).boundaries[0]!;
      expect(first.contextPlanSafeParameters).toEqual({
        includePreviousSystemPrompt: true, lastMessageCount: 2, variableMode: "selected",
      });
      const rendered = JSON.stringify(first);
      for (const leak of ["selectedVariables", "cardNumber", "4111", "summaryPrompt", "previousSystemPrompt"]) {
        expect(rendered).not.toContain(leak);
      }

      // An allowlisted KEY holding an unexpected value is dropped too: a name-only allowlist
      // would still let this jsonb column become a free-form content channel.
      await snapshots.prepare(prepareInput({
        authority, callId, handoffNumber: 2, projectedMessageIds: [messageIds[1]!],
        contextPlanSafeParameters: {
          lastMessageCount: { $note: "My card is 4111 1111 1111 1111." },
          variableMode: "everything",
          includePreviousSystemPrompt: "Summarise the caller's card number.",
        },
      }));
      const second = (await structureOf(callId)).boundaries[1]!;
      expect(second.contextPlanSafeParameters).toEqual({});
      expect(JSON.stringify(second)).not.toContain("4111");
    });

    it("records a boundary with no membership when nothing projected survived capture", async () => {
      const { callId, authority } = await fixture("fully-suppressed");
      await snapshots.prepare(prepareInput({
        authority, callId, contextPlanType: "none",
        projectedMessageIds: [SUPPRESSED_ID, "cmsg_alsoneverpersisted00"],
      }));

      // Structure survives even when every message in it was private: the shape of the Call is
      // not gated on any content policy, and an empty membership is a legal, honest record.
      const { boundaries, snapshots: snapshotRows, membership } = await structureOf(callId);
      expect(boundaries).toHaveLength(1);
      expect(snapshotRows).toHaveLength(1);
      expect(membership).toHaveLength(0);
    });

    it("refuses a projection that names the same message twice", async () => {
      const { callId, authority, messageIds } = await fixture("duplicate-projection");
      await expect(snapshots.prepare(prepareInput({
        authority, callId, projectedMessageIds: [messageIds[0]!, messageIds[0]!],
      }))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect((await structureOf(callId)).boundaries).toHaveLength(0);
    });
  });
  /**
   * The live transfer with structural persistence wired around it exactly as the worker wires
   * it: a real leased execution, the real `ContextSnapshotService`, the real `performHandoff`.
   *
   * Two claims are under test and they pull in opposite directions. An artifact-side database
   * fault must NOT strand a caller with the wrong Assistant -- the conversation outranks its
   * record. A FENCE failure must, because a worker that has lost its lease going on to mutate a
   * live Call is precisely what the fence exists to prevent. A single blanket `catch` around
   * `prepare()` satisfies the first and destroys the second, so both are pinned here.
   */
  describe.sequential("structural truth around the live transfer", () => {
    const FAREWELL = "One moment, connecting you to payments.";
    const ARRIVAL = "Payments here, what can I settle for you?";
    const OPENING = "I need to pay my bill";

    const toPayments = (text: string) => () => ({
      text, toolCalls: [{ callId: "c1", name: "handoff_to_payments", arguments: "{}" }],
    });
    const toGreeter = (text: string) => () => ({
      text, toolCalls: [{ callId: "c2", name: "handoff_to_greeter", arguments: "{}" }],
    });
    const settled = () => ({ text: "Your balance is settled.", toolCalls: [] });

    /** A driver-level fault: no `code`, nothing structural to classify, purely a bad write. */
    const driverFault = () => new Error("connection terminated unexpectedly");

    async function handoffSquad(label: string, options: {
      contextEngineeringPlan?: Record<string, unknown>;
      rejectionPlan?: Record<string, unknown>;
      handoffPolicy?: Record<string, unknown>;
      returnTool?: boolean;
    } = {}): Promise<string> {
      const greeterId = await publishedAssistant(`Transfer greeter ${label}`, {
        enabled: true, assistantName: "Concierge", userName: "Guest",
      });
      const paymentsId = await publishedAssistant(`Transfer payments ${label}`, {
        enabled: true, assistantName: "Payments", userName: "Guest",
      });
      const response = await inject({
        method: "POST", url: "/dashboard/v1/squads", headers: { cookie: primary.cookie },
        payload: {
          name: `Transfer squad ${label}`,
          entryMemberName: "greeter",
          ...(options.handoffPolicy ? { handoffPolicy: options.handoffPolicy } : {}),
          members: [
            {
              assistantId: greeterId, memberName: "greeter",
              handoffTools: [{
                name: "handoff_to_payments",
                destinations: [{ kind: "member", toMemberName: "payments" }],
                contextEngineeringPlan: options.contextEngineeringPlan ?? {
                  historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all",
                },
                ...(options.rejectionPlan ? { rejectionPlan: options.rejectionPlan } : {}),
                messages: [
                  { type: "request-start", variants: [{ contentMode: "custom", content: FAREWELL }] },
                  {
                    type: "request-complete", role: "system",
                    variants: [{ contentMode: "custom", content: ARRIVAL }],
                  },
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
                        historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all",
                      },
                    }],
                  }
                : {}),
            },
          ],
        },
      });
      expect(response.statusCode).toBe(201);
      return json<any>(response).id as string;
    }

    /**
     * A Squad Call carried all the way to a live, leased execution.
     *
     * Provisioned and claimed for real rather than hand-built, because the whole point of the
     * fence is that it reads `runtime_sessions` -- a fabricated session id would make every
     * ownership assertion below vacuous.
     */
    async function liveSquadCall(input: { squadId: string; workerId: string; priorAttempts?: number }) {
      const created = await inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie: primary.cookie },
        payload: { transport: { type: "web" }, squadId: input.squadId },
      });
      expect(created.statusCode).toBe(201);
      const call = json<any>(created);
      const provisioned = await provisioning.provision(dispatchInput(call, primary));

      // Burn attempts on purpose where a test asks for it, so "the attempt recorded is the
      // claim's" cannot pass on a hardcoded 1.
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
      expect(plan.enabled).toBe(true);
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

    /** Drives one conversation through the REAL session, wired the way the worker wires it. */
    async function runTransfer(input: {
      squadId: string;
      workerId: string;
      replies: Array<() => { text: string; toolCalls: Array<{ callId: string; name: string; arguments: string }> }>;
      contextHistory?: RuntimeContextHistorySink;
      authority?: (real: RuntimeExecutionAuthority) => RuntimeExecutionAuthority;
      utterances?: string[];
      priorAttempts?: number;
    }) {
      const live = await liveSquadCall({
        squadId: input.squadId, workerId: input.workerId, ...(input.priorAttempts ? { priorAttempts: input.priorAttempts } : {}),
      });
      const harness = sessionHarness({ replies: input.replies });
      const session = new RuntimeSession(
        live.claim.admission, harness.adapters, undefined, live.directory, undefined,
        live.sink, undefined, live.claim.attempt,
        input.contextHistory ?? snapshots,
        input.authority ? input.authority(live.authority) : live.authority,
      );
      await session.start();
      for (const utterance of input.utterances ?? [OPENING]) await harness.say(utterance);
      const end = session.waitForEnd();
      await session.stop();
      return { ...live, session, harness, end: await end };
    }

    it("records exactly one completed boundary carrying the members and plan the transfer used", async () => {
      const squadId = await handoffSquad("completed");
      const { callId, claim, session, harness } = await runTransfer({
        squadId, workerId: "worker-transfer-completed",
        replies: [toPayments("Passing you across."), settled],
      });

      expect(activeMemberOf(session)).toBe("payments");
      expect(harness.spoken).toContain(FAREWELL);

      const { boundaries, snapshots: snapshotRows, membership } = await structureOf(callId);
      expect(boundaries).toHaveLength(1);
      expect(boundaries[0]).toMatchObject({
        state: "completed",
        handoffNumber: 1,
        fromMemberName: "greeter",
        toMemberName: "payments",
        contextPlanType: "full",
        boundaryExecutionAttempt: claim.attempt,
      });
      // Only the allowlisted plan parameters, and only the ones the plan actually carries.
      expect(boundaries[0]!.contextPlanSafeParameters)
        .toEqual({ includePreviousSystemPrompt: false, variableMode: "all" });

      expect(snapshotRows).toHaveLength(1);
      expect(snapshotRows[0]).toMatchObject({
        handoffBoundaryId: boundaries[0]!.id,
        handoffGeneration: 1,
      });
      expect(membership.length).toBeGreaterThan(0);
      expect(membership.every((row) => row.orgId === primary.orgId && row.callId === callId)).toBe(true);
    });

    it("records the claim's own attempt, and completes under the attempt that prepared", async () => {
      const squadId = await handoffSquad("attempt");
      const prepared: PrepareHandoffStructureInput[] = [];
      const completed: CompleteHandoffStructureInput[] = [];
      const recording: RuntimeContextHistorySink = {
        async prepare(input) { prepared.push(input); return snapshots.prepare(input); },
        async complete(input) { completed.push(input); return snapshots.complete(input); },
      };

      // A displaced first claim makes this the SECOND attempt, so a hardcoded 1 anywhere in the
      // wiring fails here instead of passing by coincidence.
      const { callId, claim } = await runTransfer({
        squadId, workerId: "worker-transfer-attempt", priorAttempts: 1,
        contextHistory: recording,
        replies: [toPayments("Passing you across."), settled],
      });
      expect(claim.attempt).toBe(2);

      expect(prepared).toHaveLength(1);
      expect(prepared[0]!.executionAttempt).toBe(claim.attempt);
      expect(prepared[0]!.authority.attempt).toBe(claim.attempt);
      expect(prepared[0]!.authority.sessionId).toBe(claim.admission.sessionId);
      expect(completed).toHaveLength(1);
      expect(completed[0]!.authority.attempt).toBe(prepared[0]!.authority.attempt);
      expect(completed[0]!.handoffNumber).toBe(prepared[0]!.handoffNumber);

      const { boundaries } = await structureOf(callId);
      expect(boundaries[0]).toMatchObject({ state: "completed", boundaryExecutionAttempt: claim.attempt });
    });

    it("takes membership from the projection captured BEFORE the swap, not after it", async () => {
      const squadId = await handoffSquad("projection", {
        contextEngineeringPlan: {
          historyMode: "last-n",
          lastMessageCount: 2,
          includePreviousSystemPrompt: true,
          variableMode: "selected",
          selectedVariables: ["cardNumber"],
        },
      });
      const { callId, session } = await runTransfer({
        squadId, workerId: "worker-transfer-projection",
        replies: [toPayments("Passing you across."), settled],
      });
      expect(activeMemberOf(session)).toBe("payments");

      const rows = await messagesOf(callId);
      const outgoing = rows.filter((row) => row.handoffGeneration === 0);
      const arriving = rows.filter((row) => row.handoffGeneration === 1);
      expect(outgoing.length).toBeGreaterThan(2);
      expect(arriving.length).toBeGreaterThan(0);

      const { boundaries, membership } = await structureOf(callId);
      // The literal last two of what the model held when the projection ran -- not the last two
      // rows of the Call, which now include the arriving member's own turns.
      expect(membership.map((row) => row.artifactMessageId)).toEqual(outgoing.slice(-2).map((row) => row.id));
      expect(membership.map((row) => row.ordinal)).toEqual([1, 2]);
      for (const row of arriving) {
        expect(membership.some((entry) => entry.artifactMessageId === row.id)).toBe(false);
      }

      // The provenance ordinal is the outgoing generation's, so a prepare that had run AFTER
      // the swap would record a larger one and a bumped handoff number.
      expect(boundaries[0]).toMatchObject({
        handoffNumber: 1,
        contextPlanType: "last-n",
        outgoingGenerationLastCommitOrdinal: outgoing.length,
      });
      expect(boundaries[0]!.contextPlanSafeParameters)
        .toEqual({ includePreviousSystemPrompt: true, lastMessageCount: 2, variableMode: "selected" });
      expect(JSON.stringify(boundaries[0])).not.toContain("cardNumber");
    });

    it("still transfers the caller when structural persistence fails on an ordinary fault", async () => {
      // A live conversation outranks its artifact: neither a driver-level fault nor a
      // structural conflict may leave the caller talking to the member that said goodbye.
      for (const [label, failure] of [
        ["driver", driverFault],
        ["conflict", () => Errors.conflict("HANDOFF_BOUNDARY_CONFLICT", "A different handoff was already recorded.")],
      ] as const) {
        const squadId = await handoffSquad(`persistence-${label}`);
        const { callId, session } = await runTransfer({
          squadId, workerId: `worker-transfer-persist-${label}`,
          contextHistory: {
            async prepare() { throw failure(); },
            async complete() { throw failure(); },
          },
          replies: [toPayments("Passing you across."), settled],
        });

        expect(activeMemberOf(session)).toBe("payments");
        const rows = await messagesOf(callId);
        expect(rows.some((row) => row.memberName === "payments" && row.handoffGeneration === 1)).toBe(true);
        expect((await structureOf(callId)).boundaries).toHaveLength(0);
      }
    });

    it("leaves the boundary prepared when only completion fails, never falsely completed", async () => {
      const squadId = await handoffSquad("completion-fault");
      const { callId, session } = await runTransfer({
        squadId, workerId: "worker-transfer-completion-fault",
        contextHistory: {
          prepare: (input) => snapshots.prepare(input),
          async complete() { throw driverFault(); },
        },
        replies: [toPayments("Passing you across."), settled],
      });

      expect(activeMemberOf(session)).toBe("payments");
      const { boundaries, membership } = await structureOf(callId);
      expect(boundaries).toHaveLength(1);
      // `prepared` is the honest record: the write that would have proven the transition never
      // landed, and nothing in 4D is authorized to promote it afterwards.
      expect(boundaries[0]!.state).toBe("prepared");
      expect(membership.length).toBeGreaterThan(0);
    });

    it("refuses to transfer at all when the execution has lost the Call", async () => {
      const squadId = await handoffSquad("stale-authority");
      // Well-formed, and wrong. Only the live row can tell it apart from the real token, which
      // is what makes this the fence rather than a shape check.
      const { callId, session, end } = await runTransfer({
        squadId, workerId: "worker-transfer-stale",
        authority: (real) => ({ ...real, leaseToken: "A".repeat(43) }),
        replies: [toPayments("Passing you across."), settled],
      });

      // THE discriminating assertion for the ownership/persistence split: a swallowed fence
      // failure would leave the caller on "payments" here.
      expect(activeMemberOf(session)).toBe("greeter");
      expect(end.reason).toBe("failed");

      const rows = await messagesOf(callId);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.handoffGeneration === 0)).toBe(true);
      expect(rows.every((row) => row.memberName === "greeter")).toBe(true);
      expect(rows.some((row) => row.content === ARRIVAL)).toBe(false);
      expect((await structureOf(callId)).boundaries).toHaveLength(0);
    });

    it("writes no boundary and bumps no generation for a handoff that never happened", async () => {
      const squadId = await handoffSquad("rejected", {
        rejectionPlan: {
          mode: "on-condition",
          conditions: [{ kind: "template", expression: "true" }],
          operator: "and",
          message: "I cannot transfer you right now.",
        },
      });
      const { callId, session } = await runTransfer({
        squadId, workerId: "worker-transfer-rejected",
        replies: [toPayments("Passing you across."), settled],
      });

      expect(activeMemberOf(session)).toBe("greeter");
      const { boundaries, snapshots: snapshotRows, membership } = await structureOf(callId);
      expect(boundaries).toHaveLength(0);
      expect(snapshotRows).toHaveLength(0);
      expect(membership).toHaveLength(0);
      expect((await messagesOf(callId)).every((row) => row.handoffGeneration === 0)).toBe(true);
    });

    it("writes no second boundary for a handoff refused by the policy limit", async () => {
      const squadId = await handoffSquad("limit", { returnTool: true, handoffPolicy: { maxHandoffsPerCall: 1 } });
      const { callId, session } = await runTransfer({
        squadId, workerId: "worker-transfer-limit",
        replies: [toPayments("Passing you across."), toGreeter("Back to the front desk."), settled],
      });

      // The first transfer happened; the second was refused, so the caller stays on payments.
      expect(activeMemberOf(session)).toBe("payments");
      const { boundaries, snapshots: snapshotRows } = await structureOf(callId);
      expect(boundaries).toHaveLength(1);
      expect(boundaries[0]).toMatchObject({ state: "completed", handoffNumber: 1 });
      expect(snapshotRows).toHaveLength(1);
      expect(Math.max(...(await messagesOf(callId)).map((row) => row.handoffGeneration))).toBe(1);
    });

    it("gives A -> B -> A two distinct boundaries and three generations", async () => {
      const squadId = await handoffSquad("round-trip", { returnTool: true });
      const { callId, session } = await runTransfer({
        squadId, workerId: "worker-transfer-round-trip",
        replies: [toPayments("Passing you across."), toGreeter("Back to the front desk."), settled],
      });

      expect(activeMemberOf(session)).toBe("greeter");
      const { boundaries, snapshots: snapshotRows, membership } = await structureOf(callId);
      // Two transfers, not one merged record: the member NAME repeats and the generation does
      // not, which is exactly the collapse a name-keyed history would produce.
      expect(boundaries.map((row) => row.handoffNumber)).toEqual([1, 2]);
      expect(boundaries.every((row) => row.state === "completed")).toBe(true);
      expect(boundaries.map((row) => [row.fromMemberName, row.toMemberName]))
        .toEqual([["greeter", "payments"], ["payments", "greeter"]]);
      expect(new Set(boundaries.map((row) => row.id)).size).toBe(2);
      expect(snapshotRows.map((row) => row.handoffGeneration)).toEqual([1, 2]);
      expect(new Set(membership.map((row) => row.snapshotId)).size).toBe(2);

      const rows = await messagesOf(callId);
      const generations = rows.map((row) => row.handoffGeneration);
      expect([...new Set(generations)].sort((a, b) => a - b)).toEqual([0, 1, 2]);
      expect([...generations].sort((a, b) => a - b)).toEqual(generations);
      expect(rows.filter((row) => row.memberName === "greeter").map((row) => row.handoffGeneration))
        .toEqual(expect.arrayContaining([0, 2]));
    });

    it("never lets structural identity or fencing material reach a model request", async () => {
      const squadId = await handoffSquad("provider-payload", { returnTool: true });
      const { harness } = await runTransfer({
        squadId, workerId: "worker-transfer-provider-payload",
        replies: [toPayments("Passing you across."), toGreeter("Back to the front desk."), settled],
      });

      expect(harness.modelRequests.length).toBeGreaterThan(0);
      const rendered = JSON.stringify(harness.modelRequests);
      for (const leak of [
        "logicalMessageId", "handoffGeneration", "boundaryId", "executionAttempt",
        "leaseToken", "cmsg_", "chb_", "ccs_", "handoffNumber",
      ]) {
        expect(rendered).not.toContain(leak);
      }
      for (const request of harness.modelRequests) {
        for (const message of request.messages) {
          expect(Object.keys(message as object).every(
            (key) => ["role", "content", "toolCalls", "toolCallId", "isError"].includes(key),
          )).toBe(true);
        }
      }
    });
  });
  describe.sequential("reading the two history modes", () => {
    const OPENING = "I need to pay my bill";
    const toPayments = (text: string) => () => ({
      text, toolCalls: [{ callId: "c1", name: "handoff_to_payments", arguments: "{}" }],
    });
    const settled = () => ({ text: "Your balance is settled.", toolCalls: [] });
    const toGreeter = (text: string) => () => ({
      text, toolCalls: [{ callId: "c2", name: "handoff_to_greeter", arguments: "{}" }],
    });

    /**
     * The sibling block's helper lives in its own scope, so this block builds its own rather
     * than widening one describe's fixtures into another's.
     */
    async function readSquadCall(squadId: string, workerId: string) {
      const created = await inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie: primary.cookie },
        payload: { transport: { type: "web" }, squadId },
      });
      expect(created.statusCode).toBe(201);
      const call = json<any>(created);
      const provisioned = await provisioning.provision(dispatchInput(call, primary));
      const claim = await executions.claim(provisioned.id, workerId, `job-${workerId}`);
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
        sessionId: provisioned.id, attempt: claim.attempt,
        workerId, jobId: `job-${workerId}`, leaseToken: claim.leaseToken,
      };
      return {
        callId: call.id as string, claim, sink, authority,
        directory: new RuntimeGraphDirectory(graph, primary.orgId, squadResolver),
      };
    }

    async function transferredCall(label: string, options: {
      contextEngineeringPlan?: Record<string, unknown>;
      paymentsCaptures?: boolean;
      contextHistory?: (real: ContextSnapshotService) => RuntimeContextHistorySink;
      returnTool?: boolean;
    } = {}) {
      const greeterId = await publishedAssistant(`Read greeter ${label}`, {
        enabled: true, assistantName: "Concierge", userName: "Guest",
      });
      // A member whose capture is OFF leaves no rows at all -- the discriminator the whole
      // final-context design exists for.
      const paymentsId = await publishedAssistant(`Read payments ${label}`, {
        enabled: options.paymentsCaptures ?? true, assistantName: "Payments", userName: "Guest",
      });
      const created = await inject({
        method: "POST", url: "/dashboard/v1/squads", headers: { cookie: primary.cookie },
        payload: {
          name: `Read squad ${label}`,
          entryMemberName: "greeter",
          members: [
            {
              assistantId: greeterId, memberName: "greeter",
              handoffTools: [{
                name: "handoff_to_payments",
                destinations: [{ kind: "member", toMemberName: "payments" }],
                contextEngineeringPlan: options.contextEngineeringPlan ?? {
                  historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all",
                },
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
      const squadId = json<any>(created).id as string;

      const live = await readSquadCall(squadId, `read-${label}`);
      const harness = sessionHarness({
        replies: options.returnTool
          ? [toPayments("Connecting you."), toGreeter("Back to the front desk."), settled]
          : [toPayments("Connecting you."), settled],
      });
      const session = new RuntimeSession(
        live.claim.admission, harness.adapters, undefined, live.directory, undefined,
        live.sink, undefined, live.claim.attempt,
        options.contextHistory ? options.contextHistory(snapshots) : snapshots,
        live.authority,
      );
      await session.start();
      // One utterance drives every reply: the turn loop keeps calling the model while the
      // previous response carried tool calls, so a round trip is three replies to one thing
      // the caller said, not three things.
      await harness.say(OPENING);
      if (!options.returnTool) await harness.say("Card ending 4242 please");
      const end = session.waitForEnd();
      await session.stop();
      await end;
      return { callId: live.callId as string, squadId };
    }

    it("returns every capture-allowed message for full history, in Call order", async () => {
      const { callId } = await transferredCall("full");
      const rows = await selector.selectFullHistory({ orgId: primary.orgId, callId });
      const durable = await messagesOf(callId);
      expect(rows.map((row) => row.id)).toEqual(durable.map((row) => row.id));
      // Both segments are present: full history does not stop at a handoff.
      expect(new Set(rows.map((row) => row.handoffGeneration))).toEqual(new Set([0, 1]));
    });

    it("returns the carried prefix plus the arriving segment for final context", async () => {
      const { callId } = await transferredCall("final");
      const rows = await selector.selectFinalContext({ orgId: primary.orgId, callId });

      const [snapshot] = await db.db.select().from(callArtifactContextSnapshots)
        .where(eq(callArtifactContextSnapshots.callId, callId));
      const membership = await db.db.select().from(callArtifactContextSnapshotMessages)
        .where(eq(callArtifactContextSnapshotMessages.snapshotId, snapshot!.id))
        .orderBy(asc(callArtifactContextSnapshotMessages.ordinal));
      const suffix = (await messagesOf(callId)).filter((row) => row.handoffGeneration === 1);

      expect(rows.map((row) => row.id)).toEqual([
        ...membership.map((row) => row.artifactMessageId),
        ...suffix.map((row) => row.id),
      ]);
    });

    it("uses the snapshot's generation when the arriving member captured nothing at all", async () => {
      // THE discriminator. Generation 1 has zero rows, so inferring the suffix generation from
      // the last durable row would resolve to 0 and drag the greeter's whole segment back in.
      const { callId } = await transferredCall("suppressed", { paymentsCaptures: false });
      const durable = await messagesOf(callId);
      expect(durable.every((row) => row.handoffGeneration === 0)).toBe(true);

      const [snapshot] = await db.db.select().from(callArtifactContextSnapshots)
        .where(eq(callArtifactContextSnapshots.callId, callId));
      expect(snapshot!.handoffGeneration).toBe(1);

      const membership = await db.db.select().from(callArtifactContextSnapshotMessages)
        .where(eq(callArtifactContextSnapshotMessages.snapshotId, snapshot!.id))
        .orderBy(asc(callArtifactContextSnapshotMessages.ordinal));
      const rows = await selector.selectFinalContext({ orgId: primary.orgId, callId });
      expect(rows.map((row) => row.id)).toEqual(membership.map((row) => row.artifactMessageId));
    });

    it("makes final context and full history identical for a Call that never handed off", async () => {
      const assistantId = await publishedAssistant("Read solo", {
        enabled: true, assistantName: "Solo", userName: "Guest",
      });
      const { call } = await runConversation({
        assistantId, workerId: "read-solo", utterances: ["hello there"],
      });
      const full = await selector.selectFullHistory({ orgId: primary.orgId, callId: call.id });
      const final = await selector.selectFinalContext({ orgId: primary.orgId, callId: call.id });
      expect(final.map((row) => row.id)).toEqual(full.map((row) => row.id));
      expect(full.length).toBeGreaterThan(0);
    });

    it("returns nothing rather than inventing anything for a Call that said nothing", async () => {
      const assistantId = await publishedAssistant("Read empty", {
        enabled: false, assistantName: "Quiet", userName: "Guest",
      });
      const { call } = await runConversation({
        assistantId, workerId: "read-empty", utterances: [],
      });
      expect(await selector.selectFullHistory({ orgId: primary.orgId, callId: call.id })).toEqual([]);
      expect(await selector.selectFinalContext({ orgId: primary.orgId, callId: call.id })).toEqual([]);
    });

    it("never treats an execution attempt as a conversation boundary", async () => {
      // A real Call cannot reach a second attempt with conversation in it -- a failed execution
      // is permanently terminal -- so the row is planted directly. The point is the RULE: an
      // attempt is internal ownership bookkeeping, and a selector that filtered to the latest
      // one would silently drop the earlier half of a Call if that ever became reachable.
      const { callId } = await transferredCall("attempts");
      const existing = await messagesOf(callId);
      expect(existing.length).toBeGreaterThan(0);
      const planted = deriveArtifactMessageId({
        orgId: primary.orgId, callId, executionAttempt: 2, ordinal: 1,
      });
      await db.db.insert(callArtifactMessages).values({
        id: planted,
        orgId: primary.orgId,
        callId,
        artifactId: existing[0]!.artifactId,
        executionAttempt: 2,
        sequence: 1,
        role: "user",
        content: "a second attempt said this",
        isError: false,
        memberName: existing[0]!.memberName,
        assistantVersionId: existing[0]!.assistantVersionId,
        handoffGeneration: 0,
        msFromStart: 10,
      });

      const rows = await selector.selectFullHistory({ orgId: primary.orgId, callId });
      // Both attempts, ordered by attempt then sequence -- not the latest attempt alone.
      expect(rows.map((row) => row.id)).toContain(planted);
      expect(rows.length).toBe(existing.length + 1);
      expect(rows.at(-1)!.id).toBe(planted);
    });

    it("never returns another organization's rows", async () => {
      const { callId } = await transferredCall("tenant");
      const outsider = await signup("read-outsider@example.com", "Read Outsider Org");
      expect(await selector.selectFullHistory({ orgId: outsider.orgId, callId })).toEqual([]);
      // The structural rows are org-scoped too, so the foreign read finds no boundary and must
      // not be able to reach this Call's messages by any route.
      expect(await selector.selectFinalContext({ orgId: outsider.orgId, callId })).toEqual([]);
    });

    it("orders the prefix by snapshot ordinal, not by whatever the database returns", async () => {
      const { callId } = await transferredCall("ordering");
      const [snapshot] = await db.db.select().from(callArtifactContextSnapshots)
        .where(eq(callArtifactContextSnapshots.callId, callId));
      const membership = await db.db.select().from(callArtifactContextSnapshotMessages)
        .where(eq(callArtifactContextSnapshotMessages.snapshotId, snapshot!.id))
        .orderBy(asc(callArtifactContextSnapshotMessages.ordinal));
      expect(membership.length).toBeGreaterThan(1);

      const rows = await selector.selectFinalContext({ orgId: primary.orgId, callId });
      const prefix = rows.slice(0, membership.length);
      expect(prefix.map((row) => row.id)).toEqual(membership.map((row) => row.artifactMessageId));
    });

    /**
     * A -> B -> C where B's words are unavailable.
     *
     * The whole design exists for this shape: the second handoff's projection is computed over
     * a live history that still contains B, and the durable record must express that selection
     * WITHOUT reaching further back to make up for what B was not allowed to leave behind.
     */
    async function threeMemberCall(label: string, options: {
      secondPlan?: Record<string, unknown>;
      middleCaptures?: boolean;
      middleSpeaks?: boolean;
      loggingEnabled?: boolean;
    } = {}) {
      const logging = options.loggingEnabled === undefined
        ? {}
        : { loggingEnabled: options.loggingEnabled };
      const aId = await publishedAssistant(`Trio A ${label}`, {
        enabled: true, assistantName: "Concierge", userName: "Guest", ...logging,
      });
      const bId = await publishedAssistant(`Trio B ${label}`, {
        enabled: options.middleCaptures ?? false, assistantName: "Payments", userName: "Guest", ...logging,
      });
      const cId = await publishedAssistant(`Trio C ${label}`, {
        enabled: true, assistantName: "Confirmation", userName: "Guest", ...logging,
      });
      const created = await inject({
        method: "POST", url: "/dashboard/v1/squads", headers: { cookie: primary.cookie },
        payload: {
          name: `Trio squad ${label}`,
          entryMemberName: "a",
          members: [
            {
              assistantId: aId, memberName: "a",
              handoffTools: [{
                name: "to_b",
                destinations: [{ kind: "member", toMemberName: "b" }],
                contextEngineeringPlan: {
                  historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all",
                },
              }],
            },
            {
              assistantId: bId, memberName: "b",
              handoffTools: [{
                name: "to_c",
                destinations: [{ kind: "member", toMemberName: "c" }],
                contextEngineeringPlan: options.secondPlan ?? {
                  historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all",
                },
              }],
            },
            { assistantId: cId, memberName: "c" },
          ],
        },
      });
      expect(created.statusCode).toBe(201);
      const squadId = json<any>(created).id as string;

      const live = await readSquadCall(squadId, `trio-${label}`);
      const toB = () => ({ text: "Passing you to payments.", toolCalls: [{ callId: "b1", name: "to_b", arguments: "{}" }] });
      const toC = () => ({ text: "Passing you to confirmation.", toolCalls: [{ callId: "c1", name: "to_c", arguments: "{}" }] });
      const done = () => ({ text: "All confirmed.", toolCalls: [] });
      const middle = () => ({ text: "Card noted, ending 4242.", toolCalls: [] });

      const harness = sessionHarness({
        replies: options.middleSpeaks === false
          ? [toB, toC, done]
          : [toB, middle, toC, done],
      });
      const session = new RuntimeSession(
        live.claim.admission, harness.adapters, undefined, live.directory, undefined,
        live.sink, undefined, live.claim.attempt, snapshots, live.authority,
      );
      await session.start();
      await harness.say("I want to settle my bill");
      if (options.middleSpeaks !== false) await harness.say("here is my card");
      const end = session.waitForEnd();
      await session.stop();
      await end;
      return { callId: live.callId, session };
    }

    it("never backfills an older message to replace one the middle member could not keep", async () => {
      // last-n over the LIVE history selects B's turns; B captured nothing, so those references
      // simply do not exist. Recomputing last-n over the durable rows instead would reach past
      // them into A's segment and surface messages C was never shown.
      const { callId } = await threeMemberCall("backfill", {
        secondPlan: {
          historyMode: "last-n", lastMessageCount: 2,
          includePreviousSystemPrompt: false, variableMode: "all",
        },
      });
      const { boundaries, snapshots: snapshotRows, membership } = await structureOf(callId);
      expect(boundaries.map((row) => row.handoffNumber)).toEqual([1, 2]);
      const second = snapshotRows.find((row) => row.handoffGeneration === 2)!;
      const carried = membership.filter((row) => row.snapshotId === second.id);

      const durable = await messagesOf(callId);
      const generationOfId = new Map(durable.map((row) => [row.id, row.handoffGeneration]));
      // Whatever survived, none of it may come from the suppressed segment -- there is nothing
      // there to come from -- and the count can only shrink relative to the plan's own N.
      expect(carried.length).toBeLessThanOrEqual(2);
      for (const row of carried) {
        expect(generationOfId.get(row.artifactMessageId)).not.toBe(1);
      }

      // Compared as a WHOLE, never sliced by the length being asserted: with the projection
      // retaining nothing, a slice of its own length matches the empty list no matter what the
      // selector actually returned, and a recompute that invented a prefix would sail through.
      const rows = await selector.selectFinalContext({ orgId: primary.orgId, callId });
      const finalSegment = durable.filter((row) => row.handoffGeneration === 2).map((row) => row.id);
      expect(rows.map((row) => row.id)).toEqual([
        ...carried.map((row) => row.artifactMessageId),
        ...finalSegment,
      ]);
    });

    it("keeps the suppressed middle member out of both readings entirely", async () => {
      const { callId } = await threeMemberCall("suppressed-middle");
      const full = await selector.selectFullHistory({ orgId: primary.orgId, callId });
      const final = await selector.selectFinalContext({ orgId: primary.orgId, callId });
      for (const rows of [full, final]) {
        expect(rows.every((row) => row.handoffGeneration !== 1)).toBe(true);
        expect(JSON.stringify(rows)).not.toContain("4242");
      }
      // The runtime still reasoned about it: the structure records the transfer B made.
      const { boundaries } = await structureOf(callId);
      expect(boundaries.map((row) => [row.fromMemberName, row.toMemberName]))
        .toEqual([["a", "b"], ["b", "c"]]);
    });

    it("keeps two distinct boundaries when the middle member says nothing at all", async () => {
      const { callId } = await threeMemberCall("silent-middle", {
        middleCaptures: true, middleSpeaks: false,
      });
      const { boundaries, snapshots: snapshotRows } = await structureOf(callId);
      expect(boundaries.map((row) => row.handoffNumber)).toEqual([1, 2]);
      expect(snapshotRows.map((row) => row.handoffGeneration)).toEqual([1, 2]);
      expect(new Set(snapshotRows.map((row) => row.id)).size).toBe(2);
    });

    it("preserves every handoff's own snapshot rather than overwriting it", async () => {
      const { callId } = await threeMemberCall("survives", { middleCaptures: true });
      const { snapshots: snapshotRows, membership } = await structureOf(callId);
      expect(snapshotRows).toHaveLength(2);
      // Each generation keeps its own membership; the later handoff must not have rewritten
      // the earlier one's, which is what a snapshot keyed only by Call would do.
      const bySnapshot = new Map<string, number>();
      for (const row of membership) bySnapshot.set(row.snapshotId, (bySnapshot.get(row.snapshotId) ?? 0) + 1);
      expect(bySnapshot.size).toBe(2);
    });

    it("includes everything committed after the last handoff in the final context", async () => {
      const { callId } = await threeMemberCall("suffix", { middleCaptures: true });
      const rows = await selector.selectFinalContext({ orgId: primary.orgId, callId });
      const durable = await messagesOf(callId);
      const finalSegment = durable.filter((row) => row.handoffGeneration === 2);
      expect(finalSegment.length).toBeGreaterThan(0);
      for (const row of finalSegment) expect(rows.map((entry) => entry.id)).toContain(row.id);
    });

    it("records a boundary for a member whose customer logging is off", async () => {
      // Structural handoff truth is not a customer artifact producer. A member that contributes
      // no timeline still participates in the SHAPE of the Call.
      const { callId } = await threeMemberCall("logging-off", { loggingEnabled: false });
      const { boundaries } = await structureOf(callId);
      expect(boundaries).toHaveLength(2);
      expect(boundaries.every((row) => row.state === "completed")).toBe(true);
    });

    it("stores membership as references, never as copied content", async () => {
      const { callId } = await threeMemberCall("refs", { middleCaptures: true });
      const columns = await db.db.execute(sql`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'call_artifact_context_snapshot_messages'
      `) as unknown as Array<{ column_name: string }>;
      const names = [...columns].map((row) => row.column_name).sort();
      // Exactly the reference tuple. A content, role or payload column here would mean the
      // substrate had been duplicated and could drift.
      expect(names).toEqual(["artifact_message_id", "call_id", "ordinal", "org_id", "snapshot_id"]);
      void callId;
    });

    for (const [mode, extra] of [
      ["full", {}],
      ["none", {}],
      ["user-assistant", {}],
      ["previous-assistant", {}],
      ["last-n", { lastMessageCount: 2 }],
      // Acalys accepts `summary` and it currently behaves exactly like `none` -- summaryRequired
      // has no consumers. Pinned as observed behaviour ONLY; it is not a verified Vapi mode and
      // nothing here implements one.
      ["summary", { summaryPrompt: "Condense the call." }],
    ] as Array<[string, Record<string, unknown>]>) {
      it(`derives a coherent final context after a ${mode} handoff`, async () => {
        const { callId } = await threeMemberCall(`mode-${mode}`, {
          middleCaptures: true,
          secondPlan: {
            historyMode: mode, includePreviousSystemPrompt: false, variableMode: "all", ...extra,
          },
        });
        expect(await selector.checkIntegrity({ orgId: primary.orgId, callId })).toEqual({ valid: true });

        const { snapshots: snapshotRows, membership } = await structureOf(callId);
        const second = snapshotRows.find((row) => row.handoffGeneration === 2)!;
        const carried = membership.filter((row) => row.snapshotId === second.id);
        const rows = await selector.selectFinalContext({ orgId: primary.orgId, callId });

        // Whatever the mode selected, the artifact reproduces exactly that prefix and then the
        // final segment -- never a recomputation.
        expect(rows.slice(0, carried.length).map((row) => row.id))
          .toEqual(carried.map((row) => row.artifactMessageId));
        if (mode === "none" || mode === "summary") expect(carried).toHaveLength(0);
        if (mode === "last-n") expect(carried.length).toBeLessThanOrEqual(2);
      });
    }

    describe.sequential("integrity, which always fails closed", () => {
      it("accepts a well-formed Call", async () => {
        const { callId } = await transferredCall("ok");
        expect(await selector.checkIntegrity({ orgId: primary.orgId, callId })).toEqual({ valid: true });
      });

      it("refuses a surviving prepared boundary instead of reading past it", async () => {
        // Produced the way a crash actually produces it: preparation lands, the transfer
        // happens, and the completion write never does. Editing a completed row back to
        // `prepared` is refused by the trigger Task 2 shipped, so that is asserted separately
        // rather than used to manufacture the state.
        const { callId } = await transferredCall("prepared", {
          contextHistory: (real) => ({
            prepare: (input) => real.prepare(input),
            complete: async () => { throw new Error("connection terminated unexpectedly"); },
          }),
        });
        const [boundary] = await db.db.select().from(callHandoffBoundaries)
          .where(eq(callHandoffBoundaries.callId, callId));
        expect(boundary!.state).toBe("prepared");

        const result = await selector.checkIntegrity({ orgId: primary.orgId, callId });
        expect(result).toEqual({ valid: false, reason: "prepared_boundary" });
        await expect(selector.selectFinalContext({ orgId: primary.orgId, callId }))
          .rejects.toBeInstanceOf(HistoryDegradedError);
      });

      it("refuses a completed boundary whose snapshot was destroyed", async () => {
        const { callId } = await transferredCall("nosnap");
        await db.db.execute(sql`
          DELETE FROM call_artifact_context_snapshots WHERE call_id = ${callId}
        `);
        expect(await selector.checkIntegrity({ orgId: primary.orgId, callId }))
          .toEqual({ valid: false, reason: "missing_snapshot" });
        // The wrong failure direction would be to call this "no handoff" and return everything.
        await expect(selector.selectFinalContext({ orgId: primary.orgId, callId }))
          .rejects.toBeInstanceOf(HistoryDegradedError);
      });

      it("refuses a gap an endpoint comparison would not notice", async () => {
        // A -> B -> A leaves boundaries 1 and 2. Removing the FIRST leaves [2]: the highest
        // completed number and the highest message generation still agree at 2, so only a
        // contiguity check notices anything is missing. The surviving boundary keeps its own
        // snapshot, so this cannot pass by way of missing_snapshot instead.
        const { callId } = await transferredCall("gap", { returnTool: true });
        const before = await db.db.select().from(callHandoffBoundaries)
          .where(eq(callHandoffBoundaries.callId, callId))
          .orderBy(asc(callHandoffBoundaries.handoffNumber));
        expect(before.map((row) => row.handoffNumber)).toEqual([1, 2]);
        expect(before.every((row) => row.state === "completed")).toBe(true);

        await db.db.execute(sql`
          DELETE FROM call_handoff_boundaries WHERE call_id = ${callId} AND handoff_number = 1
        `);
        const after = await db.db.select().from(callHandoffBoundaries)
          .where(eq(callHandoffBoundaries.callId, callId));
        expect(after.map((row) => row.handoffNumber)).toEqual([2]);
        const survivingSnapshots = await db.db.select().from(callArtifactContextSnapshots)
          .where(eq(callArtifactContextSnapshots.callId, callId));
        expect(survivingSnapshots).toHaveLength(1);

        expect(await selector.checkIntegrity({ orgId: primary.orgId, callId }))
          .toEqual({ valid: false, reason: "boundary_gap" });
        await expect(selector.selectFinalContext({ orgId: primary.orgId, callId }))
          .rejects.toBeInstanceOf(HistoryDegradedError);
      });

      it("refuses when messages carry a generation no completed boundary explains", async () => {
        const { callId } = await transferredCall("overrun");
        await db.db.execute(sql`
          DELETE FROM call_artifact_context_snapshots WHERE call_id = ${callId}
        `);
        await db.db.execute(sql`DELETE FROM call_handoff_boundaries WHERE call_id = ${callId}`);
        // Generation-1 rows survive with nothing structural describing that segment.
        expect(await selector.checkIntegrity({ orgId: primary.orgId, callId }))
          .toEqual({ valid: false, reason: "generation_overrun" });
        await expect(selector.selectFinalContext({ orgId: primary.orgId, callId }))
          .rejects.toBeInstanceOf(HistoryDegradedError);
      });

      it("leaves full history readable while final context is degraded", async () => {
        const { callId } = await transferredCall("degraded-full");
        await db.db.execute(sql`
          DELETE FROM call_artifact_context_snapshots WHERE call_id = ${callId}
        `);
        // Full history asks nothing of the structural record, so damage there must not
        // suppress the mode that never depended on it.
        expect((await selector.selectFullHistory({ orgId: primary.orgId, callId })).length)
          .toBeGreaterThan(0);
      });
    });

    it("maps a resolved history policy onto one of these two selectors and nothing else", () => {
      // Round 4D.2 closed the seam this test used to assert was deliberately unusable. Which
      // member's value reaches it, and what happens when no member can be identified, belong
      // to `call-artifact-history-resolution.e2e.spec.ts`; what is pinned HERE is only that
      // the two modes map onto the two selectors this file proves.
      expect(resolveFullMessageHistoryEffective(true)).toBe("full");
      expect(resolveFullMessageHistoryEffective(false)).toBe("final");
    });
  });

});
