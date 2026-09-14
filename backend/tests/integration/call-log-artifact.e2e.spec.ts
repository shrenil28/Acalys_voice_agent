import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, asc, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import {
  callArtifactLogEvents, callArtifactMessages, callArtifacts, callRuntimeResolutions, runtimeSessions,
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
import { LogCaptureService } from "../../src/modules/runtime/logging/log-capture.service.js";
import { deriveEffectiveLoggingPlan } from "../../src/modules/runtime/logging/log-plan.js";
import { TranscriptCaptureService } from "../../src/modules/runtime/transcript/transcript-capture.service.js";
import { deriveEffectiveTranscriptPlan } from "../../src/modules/runtime/transcript/transcript-plan.js";
import type { RuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import { sessionHarness } from "../helpers/runtime-session-harness.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * The durable structured Call log artifact, against real PostgreSQL.
 *
 * The invariant under test throughout: `loggingEnabled` gates the CUSTOMER artifact and
 * nothing else. Acalys' own operational record of a Call -- terminal state, failure code,
 * session identity -- is written regardless, because an operator must still be able to see a
 * crash inside a member configured for privacy.
 *
 * Nothing here captures application output. Only allowlisted, deliberately constructed runtime
 * events reach the table, and the allowlist is a database CHECK.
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
    return { dispatchId: `AD_log_${this.dispatches}` };
  }
  async mintParticipant(_input: MintRuntimeParticipantInput) {
    return { participantToken: "signed-token", expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(): Promise<void> {}
  async deleteRoom(): Promise<void> {}
}

describe.sequential("durable Call log artifact", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let executions: RuntimeExecutionService;
  let provisioning: RuntimeProvisioningService;
  let logs: LogCaptureService;
  let transcripts: TranscriptCaptureService;
  let squadResolver: RuntimeSquadResolutionService;
  let cookie = "";
  let orgId = "";

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    executions = app.get(RuntimeExecutionService);
    logs = app.get(LogCaptureService);
    transcripts = app.get(TranscriptCaptureService);
    squadResolver = app.get(RuntimeSquadResolutionService);
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));

    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "log-owner@example.com", password: PASSWORD, organizationName: "Log Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;
  });

  afterAll(async () => { await app?.close(); });

  async function publishedAssistant(
    name: string,
    policy: { loggingEnabled: boolean; transcriptEnabled?: boolean },
  ): Promise<string> {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);

    const advanced = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/advanced`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: {
        loggingEnabled: policy.loggingEnabled,
        transcriptPlan: {
          enabled: policy.transcriptEnabled ?? true,
          assistantName: "",
          userName: "",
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

  /** Everything a media worker does for logs, run for real. */
  async function loggedSession(input: {
    admission: any;
    callId: string;
    executionAttempt?: number;
    replies?: Array<string | ((request: any) => any)>;
    tools?: RuntimeToolSet;
    directory?: RuntimeGraphDirectory;
    captureTranscript?: boolean;
  }) {
    const plan = deriveEffectiveLoggingPlan({
      assistantVersionId: input.admission.assistantVersionId,
      snapshot: input.admission.snapshot,
    });
    const artifact = await logs.ensureArtifact({ orgId, callId: input.callId, plan });
    let session: RuntimeSession | null = null;
    const logger = logs.createLogger({
      orgId, callId: input.callId, artifactId: artifact.artifactId,
      executionAttempt: input.executionAttempt ?? 1,
    }, () => session?.loggingEnabled() ?? false);

    let messageSink;
    if (input.captureTranscript) {
      const transcriptPlan = deriveEffectiveTranscriptPlan({
        assistantVersionId: input.admission.assistantVersionId,
        snapshot: input.admission.snapshot,
      });
      const transcriptArtifact = await transcripts.ensureArtifact({ orgId, callId: input.callId, plan: transcriptPlan });
      messageSink = transcripts.createSink({
        orgId, callId: input.callId, artifactId: transcriptArtifact.artifactId,
        executionAttempt: input.executionAttempt ?? 1,
      });
    }

    const harness = sessionHarness({ replies: input.replies ?? [] });
    session = new RuntimeSession(
      input.admission, harness.adapters, input.tools, input.directory, undefined, messageSink, logger,
    );
    return { session, harness, artifact, plan };
  }

  async function eventsOf(callId: string) {
    return db.db.select().from(callArtifactLogEvents)
      .where(eq(callArtifactLogEvents.callId, callId))
      .orderBy(asc(callArtifactLogEvents.executionAttempt), asc(callArtifactLogEvents.sequence));
  }

  async function logArtifactOf(callId: string) {
    const [artifact] = await db.db.select().from(callArtifacts).where(and(
      eq(callArtifacts.callId, callId), eq(callArtifacts.kind, "log"),
    ));
    return artifact!;
  }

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

  it("records a structured timeline of real runtime boundaries when logging is on", async () => {
    const assistantId = await publishedAssistant("Logging on", { loggingEnabled: true });
    const { call, claim } = await liveCall(assistantId, "worker-log-on");
    const { session, harness } = await loggedSession({
      admission: claim.admission, callId: call.id, replies: ["Certainly."],
    });

    await session.start();
    await harness.say("Hello");
    await session.stop();

    const events = await eventsOf(call.id);
    const types = events.map((row) => row.eventType);
    expect(types).toContain("call.runtime.started");
    expect(types).toContain("conversation.user.committed");
    expect(types).toContain("model.request.started");
    expect(types).toContain("model.request.completed");
    expect(types).toContain("voice.synthesis.completed");
    expect(types).toContain("call.runtime.finished");

    // Ordering comes from the append sequence, not from a clock two async operations can share.
    expect(events.map((row) => row.sequence)).toEqual(events.map((_row, index) => index + 1));
    expect(types.indexOf("call.runtime.started")).toBe(0);
    expect(types.lastIndexOf("call.runtime.finished")).toBe(types.length - 1);

    const modelCompleted = events.find((row) => row.eventType === "model.request.completed")!;
    expect(modelCompleted.outcome).toBe("success");
    expect(typeof modelCompleted.durationMs).toBe("number");
    expect(modelCompleted.payload).toMatchObject({ turn: 1, iteration: 0 });
    expect(await logArtifactOf(call.id)).toMatchObject({ kind: "log", desiredCapture: true });
  });

  it("produces no customer log events when the admitted policy disables logging", async () => {
    const assistantId = await publishedAssistant("Logging off", { loggingEnabled: false });
    const { call, claim } = await liveCall(assistantId, "worker-log-off");
    const { session, harness } = await loggedSession({
      admission: claim.admission, callId: call.id, replies: ["Understood."],
    });

    await session.start();
    await harness.say("My card number is 4111 1111 1111 1111");
    await session.stop();

    expect(await eventsOf(call.id)).toHaveLength(0);
    expect(await logArtifactOf(call.id)).toMatchObject({ desiredCapture: false });
  });

  it("keeps Acalys operational telemetry while the customer log is disabled", async () => {
    /**
     * The separation that matters most. A Call running inside a member with logging off must
     * still be fully visible to an operator: turning off a customer artifact is a privacy
     * control, not a way to make a crash disappear.
     */
    const assistantId = await publishedAssistant("Logging off telemetry", { loggingEnabled: false });
    const { call, claim, session: runtimeSessionRow } = await liveCall(assistantId, "worker-log-telemetry");
    const { session, harness } = await loggedSession({
      admission: claim.admission, callId: call.id, replies: ["Fine."],
    });
    await session.start();
    await harness.say("Hello");
    await session.stop();

    // Zero customer artifact events.
    expect(await eventsOf(call.id)).toHaveLength(0);

    // And the platform still records the Call's terminal truth, through a path no artifact
    // policy touches.
    await executions.finish(
      {
        sessionId: runtimeSessionRow.id, attempt: claim.attempt,
        workerId: "worker-log-telemetry", jobId: "job-worker-log-telemetry",
        leaseToken: claim.leaseToken,
      },
      { reason: "failed", error: new Error("upstream media failure") },
    );
    const [stored] = await db.db.select().from(runtimeSessions).where(eq(runtimeSessions.id, runtimeSessionRow.id));
    expect(stored).toMatchObject({ state: "failed", failureCode: "runtime_execution_failed" });
    expect(stored!.failureMessage).toBeTruthy();
    // Still nothing customer-visible, because the failure is operational.
    expect(await eventsOf(call.id)).toHaveLength(0);
  });

  it("logs A, suppresses B and resumes at C across a three-member Squad", async () => {
    /**
     * THE headline proof for this slice.
     *
     * Concierge (logging ON) hands off to Payments (logging OFF) and then to Confirmation
     * (logging ON). Policy is evaluated per event, so the customer's timeline has a real hole
     * in it. An implementation that accumulated events and wrote them when the Call ended
     * would produce all of them or none -- decided by whoever happened to be active last.
     */
    const concierge = await publishedAssistant("ABC concierge", { loggingEnabled: true });
    const payments = await publishedAssistant("ABC payments", { loggingEnabled: false });
    const confirmation = await publishedAssistant("ABC confirmation", { loggingEnabled: true });

    const squad = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: "ABC logging squad",
        entryMemberName: "concierge",
        members: [
          {
            assistantId: concierge, memberName: "concierge",
            handoffTools: [{ name: "to_payments", destinations: [{ kind: "member", toMemberName: "payments" }] }],
          },
          {
            assistantId: payments, memberName: "payments",
            handoffTools: [{ name: "to_confirmation", destinations: [{ kind: "member", toMemberName: "confirmation" }] }],
          },
          { assistantId: confirmation, memberName: "confirmation" },
        ],
      },
    });
    expect(squad.statusCode).toBe(201);
    const squadId = json<any>(squad).id as string;

    const created = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    const call = json<any>(created);
    const [resolution] = await db.db.select().from(callRuntimeResolutions)
      .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, call.id))).limit(1);
    const graph = await squadResolver.resolveAdmittedSquad(orgId, {
      squadId: resolution!.squadId!,
      entryMemberName: resolution!.squadEntryMemberName!,
      overrides: resolution!.squadOverrides,
      policy: resolution!.squadPolicy,
      members: resolution!.squadMembers,
    });
    const entry = graph.members.find((member) => member.memberName === "concierge")!;

    const { session, harness } = await loggedSession({
      admission: {
        orgId, callId: call.id, sessionId: "rts_log_abc",
        assistantVersionId: resolution!.assistantVersionId,
        snapshot: entry.snapshot,
      },
      callId: call.id,
      directory: new RuntimeGraphDirectory(graph, orgId, squadResolver),
      replies: [
        () => ({ text: "Transferring you.", toolCalls: [{ callId: "c1", name: "to_payments", arguments: "{}" }] }),
        () => ({ text: "Taking the payment now.", toolCalls: [] }),
        () => ({ text: "All done, confirming.", toolCalls: [{ callId: "c2", name: "to_confirmation", arguments: "{}" }] }),
        () => ({ text: "Your booking is confirmed.", toolCalls: [] }),
      ],
    });

    await session.start();
    await harness.say("I want to pay");                      // concierge, logged
    await harness.say("My card is 4111 1111 1111 1111");     // payments, suppressed
    await harness.say("Did that work?");                     // confirmation, logged
    await session.stop();

    const events = await eventsOf(call.id);
    const members = new Set(events.map((row) => row.memberName));

    // A and C produced events; B produced none at all.
    expect(members.has("concierge")).toBe(true);
    expect(members.has("confirmation")).toBe(true);
    expect(members.has("payments")).toBe(false);

    // The timeline resumes rather than ending at the private segment -- the proof that policy
    // is evaluated per event and not once for the Call.
    const sequences = events.map((row) => row.sequence);
    expect(sequences).toEqual([...sequences].sort((left, right) => left - right));
    const lastConcierge = Math.max(...events.filter((row) => row.memberName === "concierge").map((row) => row.sequence));
    const firstConfirmation = Math.min(...events.filter((row) => row.memberName === "confirmation").map((row) => row.sequence));
    expect(firstConfirmation).toBeGreaterThan(lastConcierge);
    // The gap is real: appends during the private segment consumed no positions at all.
    expect(events.some((row) => row.eventType === "call.runtime.finished")).toBe(true);

    // Nothing the private member did leaked in.
    expect(JSON.stringify(events)).not.toContain("4111");
    // Its ARRIVAL is not disclosed either: `handoff.completed` is emitted after the transfer,
    // so the arriving member decides whether its own involvement is recorded. The concierge's
    // handoff.started is present, because calling `to_payments` is the concierge's own action
    // under its own policy -- what stays private is everything the private member then did.
    const arrivals = events
      .filter((row) => row.eventType === "handoff.completed")
      .map((row) => (row.payload as any).toMember);
    expect(arrivals).not.toContain("payments");
    expect(arrivals).toContain("confirmation");
    expect(events.filter((row) => row.eventType === "handoff.started").length).toBeGreaterThan(0);
  });

  it("enforces logging and transcript policies independently", async () => {
    // Transcript ON, logging OFF.
    const quietLogs = await publishedAssistant("Transcript only", { loggingEnabled: false, transcriptEnabled: true });
    const first = await liveCall(quietLogs, "worker-transcript-only");
    const one = await loggedSession({
      admission: first.claim.admission, callId: first.call.id,
      replies: ["Noted."], captureTranscript: true,
    });
    await one.session.start();
    await one.harness.say("Keep my words");
    await one.session.stop();

    expect(await eventsOf(first.call.id)).toHaveLength(0);
    expect((await db.db.select().from(callArtifactMessages)
      .where(eq(callArtifactMessages.callId, first.call.id))).length).toBeGreaterThan(0);

    // Logging ON, transcript OFF.
    const quietTranscript = await publishedAssistant("Logs only", { loggingEnabled: true, transcriptEnabled: false });
    const second = await liveCall(quietTranscript, "worker-logs-only");
    const two = await loggedSession({
      admission: second.claim.admission, callId: second.call.id,
      replies: ["Noted."], captureTranscript: true,
    });
    await two.session.start();
    await two.harness.say("Forget my words");
    await two.session.stop();

    expect((await eventsOf(second.call.id)).length).toBeGreaterThan(0);
    expect(await db.db.select().from(callArtifactMessages)
      .where(eq(callArtifactMessages.callId, second.call.id))).toHaveLength(0);
    // The log knows a message was committed and how long it was, and not a word of it.
    expect(JSON.stringify(await eventsOf(second.call.id))).not.toContain("Forget my words");
  });

  it("keeps the admitted logging policy when the Assistant is edited afterwards", async () => {
    const assistantId = await publishedAssistant("Logging frozen on", { loggingEnabled: true });
    const { call, claim } = await liveCall(assistantId, "worker-log-frozen");

    const current = await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie } });
    const patched = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}/advanced`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: { loggingEnabled: false },
    });
    expect(patched.statusCode).toBe(200);
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie, "if-match": patched.headers.etag as string }, payload: {},
    });

    // The in-flight Call still logs: it was admitted with logging on.
    const { session, harness } = await loggedSession({
      admission: claim.admission, callId: call.id, replies: ["Still logged."],
    });
    await session.start();
    await harness.say("Admitted with logging on");
    await session.stop();
    expect((await eventsOf(call.id)).length).toBeGreaterThan(0);

    // A Call admitted AFTER the edit logs nothing.
    const after = await liveCall(assistantId, "worker-log-frozen-2");
    const second = await loggedSession({
      admission: after.claim.admission, callId: after.call.id, replies: ["Silent."],
    });
    await second.session.start();
    await second.harness.say("Admitted with logging off");
    await second.session.stop();
    expect(await eventsOf(after.call.id)).toHaveLength(0);
  });

  it("logs a policy turned on after the Call was admitted with it off as nothing", async () => {
    const assistantId = await publishedAssistant("Logging frozen off", { loggingEnabled: false });
    const { call, claim } = await liveCall(assistantId, "worker-log-frozen-off");

    const current = await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie } });
    const patched = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}/advanced`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: { loggingEnabled: true },
    });
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie, "if-match": patched.headers.etag as string }, payload: {},
    });

    const { session, harness } = await loggedSession({
      admission: claim.admission, callId: call.id, replies: ["Still silent."],
    });
    await session.start();
    await harness.say("Still private");
    await session.stop();
    expect(await eventsOf(call.id)).toHaveLength(0);
  });

  it("records a tool execution without its arguments, result or secrets", async () => {
    const assistantId = await publishedAssistant("Logging tools", { loggingEnabled: true });
    const { call, claim } = await liveCall(assistantId, "worker-log-tools");

    const SECRET = "sk-live-abcdef123456";
    /**
     * Two different leaks in one result, deliberately.
     *
     * The credential is the obvious one. The plain customer sentence is the one that matters
     * more: it carries no header, no scheme and no keyword, so no redaction rule would rescue
     * it if the raw result were persisted. Only recording the LENGTH keeps it out.
     */
    const PLAIN_CUSTOMER_CONTENT = "the cardholder is Dana Whitfield born 1984-07-02 card 4111111111111111";
    const tools: RuntimeToolSet = {
      definitions: [{ name: "lookup_account", description: "Look up an account.", parameters: { type: "object", properties: {} } }],
      // An external lookup: words beside it may claim what its result decides.
      speechPolicy: () => "after-result",
      async execute() {
        return { output: `${PLAIN_CUSTOMER_CONTENT} (token ${SECRET})`, isError: false };
      },
    };

    const { session, harness } = await loggedSession({
      admission: claim.admission, callId: call.id, tools,
      replies: [
        () => ({ text: "", toolCalls: [{ callId: "tc-1", name: "lookup_account", arguments: '{"pan":"4111111111111111"}' }] }),
        () => ({ text: "Your balance is 42.", toolCalls: [] }),
      ],
    });
    await session.start();
    await harness.say("What is my balance?");
    await session.stop();

    const events = await eventsOf(call.id);
    const completed = events.find((row) => row.eventType === "tool.execution.completed")!;
    expect(completed).toBeTruthy();
    expect(completed.payload).toMatchObject({ toolName: "lookup_account" });
    // The LENGTH of the result, never the result.
    expect((completed.payload as any).characterCount).toBeGreaterThan(0);

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(SECRET);
    // The part no redaction rule could catch. This is what proves the log records the size of
    // a tool result rather than the result.
    expect(serialized).not.toContain("Dana Whitfield");
    expect(serialized).not.toContain("1984-07-02");
    expect(serialized).not.toContain("4111111111111111");
  });

  it("normalizes a failing tool into a code rather than provider text", async () => {
    const assistantId = await publishedAssistant("Logging tool failure", { loggingEnabled: true });
    const { call, claim } = await liveCall(assistantId, "worker-log-tool-fail");

    const tools: RuntimeToolSet = {
      definitions: [{ name: "charge_card", description: "Charge.", parameters: { type: "object", properties: {} } }],
      speechPolicy: () => "after-result",
      async execute() {
        return { output: "upstream 502: <html>gateway error at https://psp.internal/charge?key=abcd1234</html>", isError: true };
      },
    };

    const { session, harness } = await loggedSession({
      admission: claim.admission, callId: call.id, tools,
      replies: [
        () => ({ text: "", toolCalls: [{ callId: "tc-9", name: "charge_card", arguments: "{}" }] }),
        () => ({ text: "That did not work.", toolCalls: [] }),
      ],
    });
    await session.start();
    await harness.say("Charge it");
    await session.stop();

    const events = await eventsOf(call.id);
    const failed = events.find((row) => row.eventType === "tool.execution.failed")!;
    expect(failed).toMatchObject({ outcome: "failed", errorCode: "tool_reported_error" });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("psp.internal");
    expect(serialized).not.toContain("abcd1234");
    expect(serialized).not.toContain("gateway error");
  });

  it("records one event per logical operation, even when an append is replayed", async () => {
    const assistantId = await publishedAssistant("Logging replay", { loggingEnabled: true });
    const { call, claim } = await liveCall(assistantId, "worker-log-replay");
    const { session, harness, artifact } = await loggedSession({
      admission: claim.admission, callId: call.id, replies: ["Once."],
    });
    await session.start();
    await harness.say("Say it once");
    await session.stop();

    const before = await eventsOf(call.id);
    const replayed = logs.createLogger({
      orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: 1,
    }, () => true);
    // The same logical operation, appended again as a retry would.
    await replayed.append({
      type: "conversation.user.committed",
      logicalKey: "conversation.commit:2",
      memberName: null,
      assistantVersionId: call.resolvedAssistantVersionId,
      msFromStart: 10,
      outcome: "success",
      payload: { ordinal: 2, characterCount: 11 },
    });
    expect(await eventsOf(call.id)).toHaveLength(before.length);
  });

  it("keeps two identical operations as two events", async () => {
    const assistantId = await publishedAssistant("Logging twins", { loggingEnabled: true });
    const { call, claim } = await liveCall(assistantId, "worker-log-twins");

    const tools: RuntimeToolSet = {
      definitions: [{ name: "ping", description: "Ping.", parameters: { type: "object", properties: {} } }],
      speechPolicy: () => "after-result",
      async execute() { return { output: "pong", isError: false }; },
    };
    const { session, harness } = await loggedSession({
      admission: claim.admission, callId: call.id, tools,
      replies: [
        () => ({
          text: "",
          // Two byte-identical calls apart from their ids. Deduplicating on payload would
          // silently drop the second.
          toolCalls: [
            { callId: "tc-a", name: "ping", arguments: "{}" },
            { callId: "tc-b", name: "ping", arguments: "{}" },
          ],
        }),
        () => ({ text: "Both done.", toolCalls: [] }),
      ],
    });
    await session.start();
    await harness.say("Ping twice");
    await session.stop();

    const completed = (await eventsOf(call.id)).filter((row) => row.eventType === "tool.execution.completed");
    expect(completed).toHaveLength(2);
    expect(new Set(completed.map((row) => row.id)).size).toBe(2);
    expect(JSON.stringify(completed[0]!.payload)).toBe(JSON.stringify(completed[1]!.payload));
  });

  it("keeps a second execution attempt distinct and orders every append", async () => {
    const assistantId = await publishedAssistant("Logging attempts", { loggingEnabled: true });
    const { call, claim } = await liveCall(assistantId, "worker-log-attempt");
    const first = await loggedSession({ admission: claim.admission, callId: call.id, replies: ["One."] });
    await first.session.start();
    await first.harness.say("First");
    await first.session.stop();

    const second = await loggedSession({
      admission: claim.admission, callId: call.id, executionAttempt: 2, replies: ["Two."],
    });
    await second.session.start();
    await second.harness.say("Second");
    await second.session.stop();

    const events = await eventsOf(call.id);
    const one = events.filter((row) => row.executionAttempt === 1);
    const two = events.filter((row) => row.executionAttempt === 2);
    expect(one.length).toBeGreaterThan(0);
    expect(two.length).toBeGreaterThan(0);
    // Each attempt has its own contiguous sequence, and the same logical key in both is a
    // different event rather than a duplicate.
    expect(one.map((row) => row.sequence)).toEqual(one.map((_row, index) => index + 1));
    expect(two.map((row) => row.sequence)).toEqual(two.map((_row, index) => index + 1));
    expect(one.find((row) => row.logicalEventKey === "session:started")!.id)
      .not.toBe(two.find((row) => row.logicalEventKey === "session:started")!.id);
  });

  it("refuses impossible durable states rather than accepting them", async () => {
    const assistantId = await publishedAssistant("Logging invariants", { loggingEnabled: true });
    const { call, claim } = await liveCall(assistantId, "worker-log-invariants");
    const { session, harness, artifact } = await loggedSession({
      admission: claim.admission, callId: call.id, replies: ["Ok."],
    });
    await session.start();
    await harness.say("Hello");
    await session.stop();
    const [event] = await eventsOf(call.id);

    const base = {
      orgId, callId: call.id, artifactId: artifact.artifactId,
      executionAttempt: 7, msFromStart: 1,
    };

    // Append-only: a log that can be rewritten afterwards records nothing.
    expect(await failureMessage(db.db.update(callArtifactLogEvents)
      .set({ outcome: "failed" }).where(eq(callArtifactLogEvents.id, event!.id))))
      .toMatch(/append-only/);

    // An event type outside the allowlist -- the guard that makes "only deliberately
    // constructed events reach the artifact" an invariant rather than a convention.
    expect(await failureMessage(db.db.insert(callArtifactLogEvents).values({
      ...base, id: "clog_00000000000000000000000001",
      sequence: 1, logicalEventKey: "forged:1",
      eventType: "stdout.captured", msFromStart: 1,
    }))).toMatch(/call_artifact_log_events_type_chk/);

    // An error code that could carry provider text.
    expect(await failureMessage(db.db.insert(callArtifactLogEvents).values({
      ...base, id: "clog_00000000000000000000000002",
      sequence: 2, logicalEventKey: "forged:2",
      eventType: "tool.execution.failed",
      errorCode: "upstream said https://psp.internal?key=abcd",
    }))).toMatch(/call_artifact_log_events_error_code_chk/);

    // An outcome outside the closed vocabulary.
    expect(await failureMessage(db.db.insert(callArtifactLogEvents).values({
      ...base, id: "clog_00000000000000000000000003",
      sequence: 3, logicalEventKey: "forged:3",
      eventType: "tool.execution.completed", outcome: "weird" as any,
    }))).toMatch(/call_artifact_log_events_outcome_chk/);

    // A payload beyond the durable bound.
    expect(await failureMessage(db.db.insert(callArtifactLogEvents).values({
      ...base, id: "clog_00000000000000000000000004",
      sequence: 4, logicalEventKey: "forged:4",
      eventType: "tool.execution.completed",
      payload: { blob: "x".repeat(8_000) },
    }))).toMatch(/call_artifact_log_events_payload_chk/);

    // Two events cannot claim the same append position.
    expect(await failureMessage(db.db.insert(callArtifactLogEvents).values({
      ...base, executionAttempt: 1, id: "clog_00000000000000000000000005",
      sequence: event!.sequence, logicalEventKey: "forged:5",
      eventType: "tool.execution.completed",
    }))).toMatch(/call_artifact_log_events_sequence_uidx/);
  });

  it("finalizes the artifact and scopes reads to the owning organization", async () => {
    const assistantId = await publishedAssistant("Logging finalize", { loggingEnabled: true });
    const { call, claim } = await liveCall(assistantId, "worker-log-finalize");
    const { session, harness } = await loggedSession({
      admission: claim.admission, callId: call.id, replies: ["Bye."],
    });
    await session.start();
    await harness.say("Done");
    await session.stop();

    expect(await logs.finalize({ orgId, callId: call.id })).toEqual({ state: "finalized" });
    expect(await logArtifactOf(call.id)).toMatchObject({ state: "finalized" });
    expect(await logs.finalize({ orgId, callId: call.id })).toEqual({ state: "finalized" });

    const other = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "log-intruder@example.com", password: PASSWORD, organizationName: "Other Log Org" },
    });
    const otherOrgId = json<any>(other).organization.id;
    expect(await logs.readEvents({ orgId: otherOrgId, callId: call.id })).toHaveLength(0);
    expect((await logs.readEvents({ orgId, callId: call.id })).length).toBeGreaterThan(0);
  });
});
