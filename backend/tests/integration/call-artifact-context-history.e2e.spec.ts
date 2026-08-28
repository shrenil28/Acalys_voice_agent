import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, asc, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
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
  ContextSnapshotService, type PrepareHandoffStructureInput,
} from "../../src/modules/runtime/context-history/context-snapshot.service.js";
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
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));
    primary = await signup("context-history-owner@example.com", "Context History Org");
  });

  afterAll(async () => { await app?.close(); });

  async function publishedAssistant(name: string, transcriptPlan: {
    enabled: boolean; assistantName?: string; userName?: string;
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
      expect(rows.find((row) => row.content === TOOL_TURN))
        .toMatchObject({ role: "assistant", memberName: "greeter", handoffGeneration: 0 });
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
});
