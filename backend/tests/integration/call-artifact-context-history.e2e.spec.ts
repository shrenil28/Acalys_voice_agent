import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { asc, eq } from "drizzle-orm";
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
  let cookie = "";
  let orgId = "";

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    executions = app.get(RuntimeExecutionService);
    transcripts = app.get(TranscriptCaptureService);
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));

    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "context-history-owner@example.com", password: PASSWORD, organizationName: "Context History Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;
  });

  afterAll(async () => { await app?.close(); });

  async function publishedAssistant(name: string, transcriptPlan: {
    enabled: boolean; assistantName?: string; userName?: string;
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
      headers: { cookie, "if-match": advanced.headers.etag as string }, payload: {},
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

  /** A Call carried to a live, leased execution -- where a media worker starts a session. */
  async function liveCall(assistantId: string, workerId: string) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, assistantId },
    });
    expect(created.statusCode).toBe(201);
    const call = json<any>(created);
    const session = await provisioning.provision(dispatchInput(call));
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
  }) {
    const { call, claim } = await liveCall(input.assistantId, input.workerId);
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: claim.admission.assistantVersionId,
      snapshot: claim.admission.snapshot,
    });
    const artifact = await transcripts.ensureArtifact({ orgId, callId: call.id, plan });
    const sink = transcripts.createSink({
      orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: claim.attempt,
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
});
