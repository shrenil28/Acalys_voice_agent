import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { asc, eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callArtifactMessages } from "../../src/common/db/schema.js";
import type { TransportDispatchInput } from "../../src/modules/calls/call-transport-provider.js";
import { RuntimeExecutionService } from "../../src/modules/runtime/runtime-execution.service.js";
import { RuntimeProvisioningService } from "../../src/modules/runtime/runtime-provisioning.service.js";
import { RuntimeToolResolutionService } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import type {
  EnsureRuntimeAgentDispatchInput, EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter,
} from "../../src/modules/runtime/runtime-room-adapter.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";
import { TranscriptCaptureService } from "../../src/modules/runtime/transcript/transcript-capture.service.js";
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
      claim.admission, harness.adapters, undefined, undefined, undefined, sink,
    );
    await session.start();
    for (const utterance of input.utterances) await harness.say(utterance);
    const history = session.history();
    await session.stop();
    return { call, claim, artifact, harness, plan, history };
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
});
