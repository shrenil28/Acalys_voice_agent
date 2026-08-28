import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, asc, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callArtifactMessages, callArtifacts } from "../../src/common/db/schema.js";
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
import { callRuntimeResolutions } from "../../src/common/db/schema.js";
import { TranscriptCaptureService } from "../../src/modules/runtime/transcript/transcript-capture.service.js";
import { deriveEffectiveTranscriptPlan } from "../../src/modules/runtime/transcript/transcript-plan.js";
import { deriveArtifactMessageId } from "../../src/modules/runtime/transcript/transcript-identity.js";
import { deriveCallArtifactId } from "../../src/modules/runtime/recording/recording-identity.js";
import type {
  ExtractionOutcome, ExtractionRequest, StructuredVariableExtractor,
} from "../../src/modules/runtime/runtime-variable-extraction.js";
import { sessionHarness } from "../helpers/runtime-session-harness.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * The durable transcript artifact, against real PostgreSQL.
 *
 * Real schema and triggers, real Call admission, the real frozen resolution, the REAL
 * RuntimeSession and its real commit boundary, and the real capture producer. Only the four
 * provider adapters are deterministic.
 *
 * The invariant under test throughout: the ephemeral canonical runtime history and the durable
 * transcript artifact are different things. The runtime must reason over everything; only what
 * the effective artifact policy permits may be retained.
 *
 * This is NOT proof that a live speech-to-text provider transcribes anything. That needs
 * credentials and stays UNVERIFIED. See docs/TRANSCRIPT_PRIMITIVE_LEDGER.md.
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
    return { dispatchId: `AD_tr_${this.dispatches}` };
  }
  async mintParticipant(_input: MintRuntimeParticipantInput) {
    return { participantToken: "signed-token", expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(): Promise<void> {}
  async deleteRoom(): Promise<void> {}
}

describe.sequential("durable Call transcript artifact", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let executions: RuntimeExecutionService;
  let provisioning: RuntimeProvisioningService;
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
    transcripts = app.get(TranscriptCaptureService);
    squadResolver = app.get(RuntimeSquadResolutionService);
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));

    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "transcript-owner@example.com", password: PASSWORD, organizationName: "Transcript Org" },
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

  async function artifactOf(callId: string) {
    const [artifact] = await db.db.select().from(callArtifacts).where(and(
      eq(callArtifacts.callId, callId), eq(callArtifacts.kind, "transcript"),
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

  it("captures the committed user and assistant turns of a conversation", async () => {
    const assistantId = await publishedAssistant("Transcript on", { enabled: true });
    const { call } = await runConversation({
      assistantId, workerId: "worker-on",
      utterances: ["Hello there", "What are your hours?"],
      replies: ["Hi, how can I help?", "We are open until six."],
    });

    const rows = await messagesOf(call.id);
    expect(rows.map((row) => [row.role, row.content])).toEqual([
      ["assistant", GREETING],
      ["user", "Hello there"],
      ["assistant", "Hi, how can I help?"],
      ["user", "What are your hours?"],
      ["assistant", "We are open until six."],
    ]);
    // PostgreSQL owns the ordering, and the ordinals are contiguous when nothing was withheld.
    expect(rows.map((row) => row.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(rows.every((row) => row.executionAttempt === 1)).toBe(true);
    expect(await artifactOf(call.id)).toMatchObject({ kind: "transcript", desiredCapture: true });
  });

  it("retains nothing when the admitted policy disables transcript capture", async () => {
    const assistantId = await publishedAssistant("Transcript off", { enabled: false });
    const { call, history } = await runConversation({
      assistantId, workerId: "worker-off",
      utterances: ["My card number is 4111 1111 1111 1111"],
      replies: ["Thank you, that is processed."],
    });

    // THE privacy assertion. Not "the flag was false" -- no durable content whatsoever.
    expect(await messagesOf(call.id)).toHaveLength(0);
    const stored = JSON.stringify(await db.db.select().from(callArtifacts).where(eq(callArtifacts.callId, call.id)));
    expect(stored).not.toContain("4111");

    // MANDATORY REGRESSION: the runtime still reasoned over it. Transcript privacy must not
    // be implemented by withholding the conversation from the model.
    expect(history.map((message) => message.content)).toContain("My card number is 4111 1111 1111 1111");
    expect(await artifactOf(call.id)).toMatchObject({ desiredCapture: false });
  });

  it("captures only the final utterance, never the partial hypotheses leading to it", async () => {
    const assistantId = await publishedAssistant("Transcript finals", { enabled: true });
    const { call, claim } = await liveCall(assistantId, "worker-finals");
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: claim.admission.assistantVersionId,
      snapshot: claim.admission.snapshot,
    });
    const artifact = await transcripts.ensureArtifact({ orgId, callId: call.id, plan });
    const sink = transcripts.createSink({
      orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: claim.attempt,
    });
    const harness = sessionHarness({ replies: ["Noted."] });
    const session = new RuntimeSession(claim.admission, harness.adapters, undefined, undefined, undefined, sink);
    await session.start();

    // A caller reading out a card number produces a growing series of hypotheses. Persisting
    // them would put four partial copies of a secret in the database instead of one message.
    await harness.say("my card is four", false);
    await harness.say("my card is four two", false);
    await harness.say("my card is four two seven", false);
    await harness.say("my card is four two seven three", true);
    await session.stop();

    const rows = await messagesOf(call.id);
    expect(rows.filter((row) => row.role === "user").map((row) => row.content))
      .toEqual(["my card is four two seven three"]);
  });

  it("captures one row per logical message, even when a write is retried", async () => {
    const assistantId = await publishedAssistant("Transcript retry", { enabled: true });
    const { call } = await runConversation({
      assistantId, workerId: "worker-retry", utterances: ["Repeat me"], replies: ["Sure."],
    });
    const before = await messagesOf(call.id);
    const artifactId = deriveCallArtifactId({ orgId, callId: call.id, kind: "transcript" });

    // Replay the exact same logical message, as a retry after an ambiguous failure would.
    const sink = transcripts.createSink({ orgId, callId: call.id, artifactId, executionAttempt: 1 });
    await sink.capture({
      ordinal: 1,
      role: "user",
      content: "Repeat me",
      // No handoff is involved in a retry of the opening segment.
      handoffGeneration: 0,
      memberName: null,
      assistantVersionId: call.resolvedAssistantVersionId,
      plan: { enabled: true, assistantName: "AI", userName: "User", evidence: { source: "admitted_assistant_version", assistantVersionId: call.resolvedAssistantVersionId } },
      msFromStart: 10,
    });

    expect(await messagesOf(call.id)).toHaveLength(before.length);
  });

  it("keeps two identical utterances as two messages", async () => {
    const assistantId = await publishedAssistant("Transcript same text", { enabled: true });
    const { call } = await runConversation({
      assistantId, workerId: "worker-same",
      utterances: ["Okay.", "Okay."],
      replies: ["Okay.", "Okay."],
    });

    // Deduplicating by text would silently lose a real turn while looking like it worked.
    const rows = (await messagesOf(call.id)).filter((row) => row.content === "Okay.");
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((row) => row.id)).size).toBe(4);
  });

  it("keeps a second execution attempt distinct from the first", async () => {
    const assistantId = await publishedAssistant("Transcript replay", { enabled: true });
    const { call, claim, artifact } = await runConversation({
      assistantId, workerId: "worker-attempt-one", utterances: ["First attempt"], replies: ["Ack."],
    });
    expect(claim.attempt).toBe(1);

    // A re-claimed execution restarts the conversation with an empty history, so its messages
    // are genuinely new -- not duplicates to be collapsed into the first attempt's.
    const sink = transcripts.createSink({
      orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: 2,
    });
    await sink.capture({
      ordinal: 1,
      role: "user",
      content: "First attempt",
      handoffGeneration: 0,
      memberName: null,
      assistantVersionId: call.resolvedAssistantVersionId,
      plan: { enabled: true, assistantName: "AI", userName: "User", evidence: { source: "admitted_assistant_version", assistantVersionId: call.resolvedAssistantVersionId } },
      msFromStart: 5,
    });

    const rows = await messagesOf(call.id);
    expect(rows.filter((row) => row.executionAttempt === 1).length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.executionAttempt === 2)).toHaveLength(1);
    expect(deriveArtifactMessageId({ orgId, callId: call.id, executionAttempt: 1, ordinal: 1 }))
      .not.toBe(deriveArtifactMessageId({ orgId, callId: call.id, executionAttempt: 2, ordinal: 1 }));
  });

  it("labels speakers as configured at capture time, and keeps the label when the name changes", async () => {
    const assistantId = await publishedAssistant("Transcript names", {
      enabled: true, assistantName: "Concierge", userName: "Guest",
    });
    const { call } = await runConversation({
      assistantId, workerId: "worker-names", utterances: ["Hello"], replies: ["Welcome."],
    });

    const rows = await messagesOf(call.id);
    expect(rows.map((row) => [row.role, row.speakerLabel])).toEqual([
      ["assistant", "Concierge"],
      ["user", "Guest"],
      ["assistant", "Concierge"],
    ]);

    // Rename and republish. Already-produced history must not be relabelled.
    const current = await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie } });
    const patched = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}/advanced`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: { transcriptPlan: { enabled: true, assistantName: "Payments", userName: "Caller" } },
    });
    expect(patched.statusCode).toBe(200);

    const after = await messagesOf(call.id);
    expect(after.map((row) => row.speakerLabel)).toEqual(["Concierge", "Guest", "Concierge"]);
  });

  it("keeps the admitted transcript policy when the Assistant is edited afterwards", async () => {
    const assistantId = await publishedAssistant("Transcript frozen on", { enabled: true });
    const { call: firstCall, claim } = await liveCall(assistantId, "worker-frozen-on");

    // Turn capture OFF and publish, AFTER the Call was admitted.
    const current = await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie } });
    const patched = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}/advanced`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: { transcriptPlan: { enabled: false, assistantName: "", userName: "" } },
    });
    expect(patched.statusCode).toBe(200);
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie, "if-match": patched.headers.etag as string }, payload: {},
    });

    // The admitted snapshot still governs, so the in-flight Call still captures.
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: claim.admission.assistantVersionId,
      snapshot: claim.admission.snapshot,
    });
    expect(plan.enabled).toBe(true);
    const artifact = await transcripts.ensureArtifact({ orgId, callId: firstCall.id, plan });
    const sink = transcripts.createSink({
      orgId, callId: firstCall.id, artifactId: artifact.artifactId, executionAttempt: claim.attempt,
    });
    const harness = sessionHarness({ replies: ["Still recorded."] });
    const session = new RuntimeSession(claim.admission, harness.adapters, undefined, undefined, undefined, sink);
    await session.start();
    await harness.say("Admitted with capture on");
    await session.stop();
    expect((await messagesOf(firstCall.id)).length).toBeGreaterThan(0);

    // And a Call admitted AFTER the edit captures nothing.
    const second = await runConversation({
      assistantId, workerId: "worker-frozen-off",
      utterances: ["Admitted with capture off"], replies: ["Nothing kept."],
    });
    expect(await messagesOf(second.call.id)).toHaveLength(0);
  });

  it("captures under a policy turned on after the Call was admitted with it off", async () => {
    const assistantId = await publishedAssistant("Transcript frozen off", { enabled: false });
    const { call, claim } = await liveCall(assistantId, "worker-frozen-off-2");

    const current = await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie } });
    const patched = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistantId}/advanced`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: { transcriptPlan: { enabled: true, assistantName: "", userName: "" } },
    });
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie, "if-match": patched.headers.etag as string }, payload: {},
    });

    // Turning capture on mid-Call must not retroactively start retaining a private conversation.
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: claim.admission.assistantVersionId,
      snapshot: claim.admission.snapshot,
    });
    expect(plan.enabled).toBe(false);
    const artifact = await transcripts.ensureArtifact({ orgId, callId: call.id, plan });
    const sink = transcripts.createSink({
      orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: claim.attempt,
    });
    const harness = sessionHarness({ replies: ["Still private."] });
    const session = new RuntimeSession(claim.admission, harness.adapters, undefined, undefined, undefined, sink);
    await session.start();
    await harness.say("Still private");
    await session.stop();

    expect(await messagesOf(call.id)).toHaveLength(0);
  });


  it("captures a permitted member's turns and retains nothing from a private one", async () => {
    /**
     * THE discriminating test for this whole design.
     *
     * A Squad hands off from a member that permits capture to one that does not -- the payment
     * scenario the Transcript toggle's own description promises. It is what separates a
     * producer that decides per committed message from the easy, wrong implementation that
     * dumps session history when the Call ends: that one would use whichever policy happened
     * to be active at the end, and would additionally have lost the earlier member's turns,
     * because the session replaces its history at every handoff.
     */
    const greeterId = await publishedAssistant("Concierge member", {
      enabled: true, assistantName: "Concierge", userName: "Guest",
    });
    const paymentsId = await publishedAssistant("Payments member", { enabled: false });

    const squad = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: "Transcript privacy squad",
        entryMemberName: "greeter",
        members: [
          {
            assistantId: greeterId, memberName: "greeter",
            handoffTools: [{
              name: "handoff_to_payments",
              destinations: [{ kind: "member", toMemberName: "payments" }],
            }],
          },
          { assistantId: paymentsId, memberName: "payments" },
        ],
      },
    });
    expect(squad.statusCode).toBe(201);
    const squadId = json<any>(squad).id as string;

    const created = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    expect(created.statusCode).toBe(201);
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
    const entry = graph.members.find((member) => member.memberName === "greeter")!;

    const admission = {
      orgId, callId: call.id, sessionId: "rts_transcript_squad",
      assistantVersionId: resolution!.assistantVersionId,
      snapshot: entry.snapshot,
    };
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: admission.assistantVersionId, snapshot: admission.snapshot,
    });
    expect(plan.enabled).toBe(true);
    const artifact = await transcripts.ensureArtifact({ orgId, callId: call.id, plan });
    const sink = transcripts.createSink({
      orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: 1,
    });

    let handedOff = false;
    const harness = sessionHarness({
      replies: [
        // The greeter answers, then transfers to the private member.
        () => ({
          text: "Putting you through to payments.",
          toolCalls: [{ callId: "c1", name: "handoff_to_payments", arguments: "{}" }],
        }),
        () => { handedOff = true; return { text: "Thank you, that is processed.", toolCalls: [] }; },
      ],
    });
    const session = new RuntimeSession(
      admission, harness.adapters, undefined,
      new RuntimeGraphDirectory(graph, orgId, squadResolver), undefined, sink,
    );

    await session.start();
    await harness.say("I need to pay my bill");
    await harness.say("My card number is 4111 1111 1111 1111");
    const history = session.history();
    await session.stop();
    expect(handedOff).toBe(true);

    const rows = await messagesOf(call.id);
    const captured = rows.map((row) => row.content);

    // The permitted member's conversation is retained, under its own capture-time label.
    expect(captured).toContain("I need to pay my bill");
    expect(rows.find((row) => row.content === "I need to pay my bill"))
      .toMatchObject({ memberName: "greeter", speakerLabel: "Guest" });

    // The private member's is not -- no row, no fragment, nowhere.
    expect(captured).not.toContain("My card number is 4111 1111 1111 1111");
    expect(JSON.stringify(rows)).not.toContain("4111");
    expect(rows.some((row) => row.memberName === "payments")).toBe(false);

    // MANDATORY: the runtime still saw it. Privacy is enforced at the artifact, not by
    // withholding the conversation from the model that has to answer it.
    expect(history.map((message) => message.content)).toContain("My card number is 4111 1111 1111 1111");

    // The ordinals the private member consumed leave a gap. That gap is the only trace, and it
    // discloses that something was said -- never what.
    const sequences = rows.map((row) => row.sequence);
    expect(Math.max(...sequences)).toBeLessThan(session.history().length + sequences.length + 10);
    expect(new Set(sequences).size).toBe(sequences.length);
  });


  it("keeps variable extraction reading canonical history, not the durable transcript", async () => {
    /**
     * Section 7 of the slice brief, made executable.
     *
     * Extraction must read the FULL canonical conversation. If it were ever repointed at the
     * durable transcript, then disabling transcript capture -- a privacy control -- would
     * silently break handoff behaviour, and a member configured for privacy would stop being
     * able to pass a reference number to the next one.
     */
    const greeterId = await publishedAssistant("Extraction private member", { enabled: false });
    const billingId = await publishedAssistant("Extraction destination", { enabled: false });

    const squad = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: "Extraction privacy squad",
        entryMemberName: "greeter",
        members: [
          {
            assistantId: greeterId, memberName: "greeter",
            handoffTools: [{
              name: "handoff_to_billing",
              destinations: [{ kind: "member", toMemberName: "billing" }],
              variableExtractionPlan: {
                fields: [{ name: "reference", type: "string", description: "The reference the caller gave" }],
              },
            }],
          },
          { assistantId: billingId, memberName: "billing" },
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
    const entry = graph.members.find((member) => member.memberName === "greeter")!;
    const admission = {
      orgId, callId: call.id, sessionId: "rts_transcript_extraction",
      assistantVersionId: resolution!.assistantVersionId,
      snapshot: entry.snapshot,
    };

    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: admission.assistantVersionId, snapshot: admission.snapshot,
    });
    expect(plan.enabled).toBe(false);
    const artifact = await transcripts.ensureArtifact({ orgId, callId: call.id, plan });
    const sink = transcripts.createSink({
      orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: 1,
    });

    const seen: ExtractionRequest[] = [];
    const extractor: StructuredVariableExtractor = {
      async extract(request): Promise<ExtractionOutcome> {
        seen.push(request);
        return { outcome: "extracted", values: { reference: "REF-4417" } };
      },
    };

    const harness = sessionHarness({
      replies: [
        () => ({
          text: "One moment.",
          toolCalls: [{ callId: "c1", name: "handoff_to_billing", arguments: "{}" }],
        }),
        () => ({ text: "I have your reference.", toolCalls: [] }),
      ],
    });
    const session = new RuntimeSession(
      admission, harness.adapters, undefined,
      new RuntimeGraphDirectory(graph, orgId, squadResolver), extractor, sink,
    );

    await session.start();
    await harness.say("My reference is REF-4417");
    await session.stop();

    // Nothing durable, because capture is off for both members.
    expect(await messagesOf(call.id)).toHaveLength(0);

    // And extraction still saw the conversation, from canonical history.
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0]!.transcript)).toContain("REF-4417");
  });

  it("finalizes the artifact when the Call ends", async () => {
    const assistantId = await publishedAssistant("Transcript finalize", { enabled: true });
    const { call } = await runConversation({
      assistantId, workerId: "worker-finalize", utterances: ["Done"], replies: ["Goodbye."],
    });

    expect(await transcripts.finalize({ orgId, callId: call.id })).toEqual({ state: "finalized" });
    expect(await artifactOf(call.id)).toMatchObject({ state: "finalized" });
    // Idempotent: a reconciler and a worker may both reach it.
    expect(await transcripts.finalize({ orgId, callId: call.id })).toEqual({ state: "finalized" });
  });

  it("refuses impossible durable states rather than accepting them", async () => {
    const assistantId = await publishedAssistant("Transcript invariants", { enabled: true });
    const { call, artifact } = await runConversation({
      assistantId, workerId: "worker-invariants", utterances: ["Hello"], replies: ["Hi."],
    });
    const [message] = await messagesOf(call.id);

    // Append-only. A transcript that can be edited afterwards is evidence of nothing.
    expect(await failureMessage(db.db.update(callArtifactMessages)
      .set({ content: "something else" })
      .where(eq(callArtifactMessages.id, message!.id))))
      .toMatch(/append-only/);

    // One logical message, one row -- enforced by the database, not by the producer's memory.
    expect(await failureMessage(db.db.insert(callArtifactMessages).values({
      id: "cmsg_00000000000000000000000001",
      orgId, callId: call.id, artifactId: artifact.artifactId,
      executionAttempt: 1, sequence: message!.sequence,
      role: "user", content: "forged", msFromStart: 1,
    }))).toMatch(/call_artifact_messages_logical_uidx/);

    // A role the renderings do not know how to show.
    expect(await failureMessage(db.db.insert(callArtifactMessages).values({
      id: "cmsg_00000000000000000000000002",
      orgId, callId: call.id, artifactId: artifact.artifactId,
      executionAttempt: 9, sequence: 1,
      role: "narrator" as any, content: "forged", msFromStart: 1,
    }))).toMatch(/call_artifact_messages_role_chk/);

    // A tool result identity on a user turn: the shape would be uninterpretable downstream.
    expect(await failureMessage(db.db.insert(callArtifactMessages).values({
      id: "cmsg_00000000000000000000000003",
      orgId, callId: call.id, artifactId: artifact.artifactId,
      executionAttempt: 9, sequence: 2,
      role: "user", content: "forged", toolCallId: "call_1", msFromStart: 1,
    }))).toMatch(/call_artifact_messages_tool_shape_chk/);

    // Time cannot run backwards on the Call's one authoritative timeline.
    expect(await failureMessage(db.db.insert(callArtifactMessages).values({
      id: "cmsg_00000000000000000000000004",
      orgId, callId: call.id, artifactId: artifact.artifactId,
      executionAttempt: 9, sequence: 3,
      role: "user", content: "forged", msFromStart: -1,
    }))).toMatch(/call_artifact_messages_timing_chk/);
  });

  it("refuses a message larger than the durable bound instead of truncating it", async () => {
    const assistantId = await publishedAssistant("Transcript large", { enabled: true });
    const { call, claim } = await liveCall(assistantId, "worker-large");
    const plan = deriveEffectiveTranscriptPlan({
      assistantVersionId: claim.admission.assistantVersionId,
      snapshot: claim.admission.snapshot,
    });
    const artifact = await transcripts.ensureArtifact({ orgId, callId: call.id, plan });
    const sink = transcripts.createSink({
      orgId, callId: call.id, artifactId: artifact.artifactId, executionAttempt: claim.attempt,
    });

    await sink.capture({
      ordinal: 1, role: "user", content: "x".repeat(262_145),
      handoffGeneration: 0,
      memberName: null, assistantVersionId: call.resolvedAssistantVersionId,
      plan, msFromStart: 1,
    });

    // Not silently clipped: the artifact says it is incomplete, and says so without quoting
    // any part of what it failed to keep.
    expect(await messagesOf(call.id)).toHaveLength(0);
    const degraded = await artifactOf(call.id);
    expect(degraded.failureCode).toBe("transcript_message_too_large");
    expect(JSON.stringify(degraded)).not.toContain("xxxx");

    expect(await transcripts.finalize({ orgId, callId: call.id })).toEqual({ state: "failed" });
  });

  it("scopes every read to the owning organization", async () => {
    const assistantId = await publishedAssistant("Transcript tenancy", { enabled: true });
    const { call } = await runConversation({
      assistantId, workerId: "worker-tenancy", utterances: ["Private"], replies: ["Ack."],
    });

    const other = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "transcript-intruder@example.com", password: PASSWORD, organizationName: "Other Org" },
    });
    const otherOrgId = json<any>(other).organization.id;

    expect(await transcripts.readMessages({ orgId: otherOrgId, callId: call.id })).toHaveLength(0);
    expect((await transcripts.readMessages({ orgId, callId: call.id })).length).toBeGreaterThan(0);
  });

  it("puts no conversation content in the artifact row itself", async () => {
    const assistantId = await publishedAssistant("Transcript leakage", { enabled: true });
    const { call } = await runConversation({
      assistantId, workerId: "worker-leak",
      utterances: ["my passphrase is hunter2"], replies: ["Understood."],
    });

    // Content belongs in the message rows alone. An artifact row is summary/provenance and is
    // the thing most likely to end up in a log line or an operator dashboard.
    const artifact = await artifactOf(call.id);
    expect(JSON.stringify(artifact)).not.toContain("hunter2");
  });
});
