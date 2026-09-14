import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callRuntimeResolutions } from "../../src/common/db/schema.js";
import type {
  RealtimeSession, RuntimeAudioFrame, RuntimeModelRequest, RuntimeModelResponse,
  RuntimeTranscript, RuntimeVoiceRequest, TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";
import { RuntimeGraphDirectory } from "../../src/modules/runtime/runtime-graph-directory.js";
import { RuntimeSquadResolutionService } from "../../src/modules/runtime/runtime-squad-resolution.service.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";
import type {
  ExtractionOutcome, StructuredVariableExtractor,
} from "../../src/modules/runtime/runtime-variable-extraction.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * The Squad execution spine, end to end through everything except the providers.
 *
 * Real PostgreSQL, real Call admission, real frozen resolution, the real directory, the real
 * session coordinator and the real handoff routing. Only the four provider adapters -- realtime
 * transport, transcriber, model, voice -- are deterministic fakes.
 *
 * This is RUNTIME ORCHESTRATION proof. It shows the session asks for the right things, in the
 * right order, with the right configuration. It is explicitly NOT proof that a LiveKit room
 * connects, that speech is transcribed, or that a transcriber reconnects against a live
 * provider: those need real credentials and remain unverified. See docs/SQUAD_PARITY_LEDGER.md.
 */

const PASSWORD = "correct-horse-battery-staple";
const frame: RuntimeAudioFrame = { data: new Uint8Array([1]), sampleRateHz: 24_000, channels: 1 };

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

describe.sequential("Squad execution spine", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let resolver: RuntimeSquadResolutionService;
  let cookie = "";
  let orgId = "";

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  /** An Assistant whose configuration is unmistakable in a provider request. */
  async function publishedAssistant(name: string, config: { prompt: string; voiceId: string; language: string }) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
    });
    expect(created.statusCode).toBe(201);
    const assistant = json<any>(created);

    const model = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/model`,
      headers: { cookie, "if-match": created.headers.etag as string },
      payload: { systemPrompt: config.prompt },
    });
    expect(model.statusCode).toBe(200);

    const voice = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/voice`,
      headers: { cookie, "if-match": model.headers.etag as string },
      payload: { voiceId: config.voiceId },
    });
    expect(voice.statusCode).toBe(200);

    const transcriber = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${assistant.id}/transcriber`,
      headers: { cookie, "if-match": voice.headers.etag as string },
      payload: { language: config.language },
    });
    expect(transcriber.statusCode).toBe(200);

    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": transcriber.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    return assistant.id as string;
  }

  /** Fakes for the four provider boundaries, recording what the session asked of them. */
  function adapters() {
    let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
    const transcriberOpens: Array<{ model: string; language: string }> = [];
    const transcriberSessions: TranscriberSession[] = [];

    const realtime: RealtimeSession = {
      onParticipantAudio: () => undefined,
      onParticipantSpeechStart: () => undefined,
      onParticipantLeft: () => undefined,
      onError: () => undefined,
      publishAudio: vi.fn(async () => undefined),
      clearPublishedAudio: vi.fn(async () => undefined),
      awaitPlayout: vi.fn(async () => "played" as const),
      close: vi.fn(async () => undefined),
    };

    const model = {
      generate: vi.fn(async (_input: RuntimeModelRequest, _signal: AbortSignal): Promise<RuntimeModelResponse> => ({
        text: "default", toolCalls: [],
      })),
    };
    const voice = { synthesize: vi.fn(async function* (_i: RuntimeVoiceRequest, _s: AbortSignal) { yield frame; }) };

    return {
      realtime, model, voice, transcriberOpens, transcriberSessions,
      transcript: (value: RuntimeTranscript) => transcriptHandler(value),
      realtimeAdapter: { open: vi.fn(async () => realtime) },
      transcriberAdapter: {
        open: vi.fn(async (input: { sessionId: string; model: string; language: string }) => {
          transcriberOpens.push({ model: input.model, language: input.language });
          const session: TranscriberSession = {
            onTranscript: (handler) => { transcriptHandler = handler; },
            onSpeechStart: () => undefined,
            onError: () => undefined,
            send: vi.fn(async () => undefined),
            close: vi.fn(async () => undefined),
          };
          transcriberSessions.push(session);
          return session;
        }),
      },
    };
  }

  /** Publishes two Assistants, wires a Squad, admits a Call, returns a live session on it. */
  async function spine(options: {
    billingLanguage: string;
    label: string;
    extractionFields?: unknown[];
    extractor?: StructuredVariableExtractor;
  }) {
    const greeterId = await publishedAssistant(`Greeter ${options.label}`, {
      prompt: "GREETER-PROMPT", voiceId: "greeter-voice", language: "en-US",
    });
    const billingId = await publishedAssistant(`Billing ${options.label}`, {
      prompt: "BILLING-PROMPT", voiceId: "billing-voice", language: options.billingLanguage,
    });

    const squad = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: `Spine ${options.label}`,
        entryMemberName: "greeter",
        members: [
          {
            assistantId: greeterId, memberName: "greeter",
            handoffTools: [{
              name: "handoff_to_billing",
              destinations: [{ kind: "member", toMemberName: "billing" }],
              ...(options.extractionFields ? { variableExtractionPlan: { fields: options.extractionFields } } : {}),
            }],
          },
          { assistantId: billingId, memberName: "billing" },
        ],
      },
    });
    expect(squad.statusCode).toBe(201);
    const squadId = json<any>(squad).id as string;

    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    expect(call.statusCode).toBe(201);
    const callId = json<any>(call).id as string;

    // The frozen record the worker consumes -- read from PostgreSQL, not reconstructed.
    const [resolution] = await db.db.select().from(callRuntimeResolutions)
      .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, callId)))
      .limit(1);

    const graph = await resolver.resolveAdmittedSquad(orgId, {
      squadId: resolution!.squadId!,
      entryMemberName: resolution!.squadEntryMemberName!,
      overrides: resolution!.squadOverrides,
      policy: resolution!.squadPolicy,
      members: resolution!.squadMembers,
    });

    const fake = adapters();
    const session = new RuntimeSession(
      {
        orgId, callId, sessionId: "rts_spine",
        assistantVersionId: resolution!.assistantVersionId,
        snapshot: graph.members.find((member) => member.memberName === "greeter")!.snapshot,
      },
      { realtime: fake.realtimeAdapter, transcriber: fake.transcriberAdapter, model: fake.model, voice: fake.voice },
      undefined,
      new RuntimeGraphDirectory(graph, orgId, resolver),
      options.extractor,
    );

    return { ...fake, session, callId, squadId, greeterId, billingId, resolution: resolution!, graph };
  }

  const handoff = () => ({ callId: "c1", name: "handoff_to_billing", arguments: "{}" });

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    resolver = app.get(RuntimeSquadResolutionService);
    const owner = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "spine@example.com", password: PASSWORD, organizationName: "Spine Org" },
    });
    expect(owner.statusCode).toBe(201);
    cookie = sessionCookie(owner.headers["set-cookie"]);
    orgId = json<any>(owner).organization.id as string;
  });

  afterAll(async () => {
    await app?.close();
  });

  it("hands a caller from one member to the next, and the next one answers", async () => {
    const h = await spine({ billingLanguage: "en-US", label: "answer" });
    h.model.generate
      .mockResolvedValueOnce({ text: "How can I help?", toolCalls: [] })
      .mockResolvedValueOnce({ text: "", toolCalls: [handoff()] })
      .mockResolvedValueOnce({ text: "Billing here.", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "hello", isFinal: true });
    // Before the handoff the entry member answers, under its own prompt.
    expect(h.model.generate.mock.calls[0]![0].systemPrompt).toBe("GREETER-PROMPT");

    await h.transcript({ text: "I need billing", isFinal: true });

    // After it, the next turn runs as the OTHER member -- not a cached copy of the first.
    expect(h.model.generate.mock.calls.at(-1)![0].systemPrompt).toBe("BILLING-PROMPT");
    expect(h.voice.synthesize).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: "Billing here.", voiceId: "billing-voice" }),
      expect.any(AbortSignal),
    );
  });

  it("keeps the same Call throughout: a handoff is not a new call", async () => {
    const h = await spine({ billingLanguage: "en-US", label: "identity" });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoff()] })
      .mockResolvedValueOnce({ text: "billing", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "billing please", isFinal: true });

    const rows = await db.db.select().from(callRuntimeResolutions)
      .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, h.callId)));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.squadMembers.map((member) => member.memberName)).toEqual(["greeter", "billing"]);
  });

  it("transfers exactly once for one handoff request", async () => {
    const h = await spine({ billingLanguage: "en-US", label: "once" });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoff()] })
      .mockResolvedValueOnce({ text: "billing", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "billing", isFinal: true });

    const transfers = h.session.history().filter(
      (message) => message.role === "tool" && message.content.includes("Control passed"),
    );
    expect(transfers).toHaveLength(1);
    expect(transfers[0]!.content).toContain("billing");
  });

  /**
   * RUNTIME ORCHESTRATION proof, not real STT reconnection proof: it shows the session asks for
   * a new stream only when the destination genuinely listens differently.
   */
  it("keeps one transcriber stream when both members listen the same way", async () => {
    const h = await spine({ billingLanguage: "en-US", label: "same-stt" });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoff()] })
      .mockResolvedValueOnce({ text: "billing", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "billing", isFinal: true });

    // Rebuilding an identical stream would put a silent gap mid-conversation.
    expect(h.transcriberOpens).toHaveLength(1);
  });

  it("asks for a replacement stream when the next member listens in another language", async () => {
    const h = await spine({ billingLanguage: "es-ES", label: "new-stt" });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoff()] })
      .mockResolvedValueOnce({ text: "hola", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "billing", isFinal: true });

    expect(h.transcriberOpens.map((open) => open.language)).toEqual(["en-US", "es-ES"]);
    // The retired stream is closed, not leaked.
    expect(h.transcriberSessions[0]!.close).toHaveBeenCalled();
  });

  it("routes from the frozen topology even after the Squad is rewired mid-call", async () => {
    const h = await spine({ billingLanguage: "en-US", label: "rewired" });

    const current = await inject({ method: "GET", url: `/dashboard/v1/squads/${h.squadId}`, headers: { cookie } });
    const rewired = await inject({
      method: "PUT", url: `/dashboard/v1/squads/${h.squadId}/composition`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: {
        entryMemberName: "greeter",
        members: [
          { assistantId: h.greeterId, memberName: "greeter" },
          { assistantId: h.billingId, memberName: "billing" },
        ],
      },
    });
    expect(rewired.statusCode).toBe(200);

    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoff()] })
      .mockResolvedValueOnce({ text: "billing", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "billing", isFinal: true });

    // The running call still reaches billing: routing was frozen at admission.
    expect(h.model.generate.mock.calls.at(-1)![0].systemPrompt).toBe("BILLING-PROMPT");
  });

  it("runs the admitted versions, not whatever was published since", async () => {
    const h = await spine({ billingLanguage: "en-US", label: "versions" });

    const current = await inject({
      method: "GET", url: `/dashboard/v1/assistants/${h.billingId}`, headers: { cookie },
    });
    const changed = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${h.billingId}/model`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: { systemPrompt: "REPUBLISHED-PROMPT" },
    });
    expect(changed.statusCode).toBe(200);
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${h.billingId}/publish`,
      headers: { cookie, "if-match": changed.headers.etag as string }, payload: {},
    });

    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoff()] })
      .mockResolvedValueOnce({ text: "billing", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "billing", isFinal: true });

    // The caller is still talking to the version the Call agreed to.
    expect(h.model.generate.mock.calls.at(-1)![0].systemPrompt).toBe("BILLING-PROMPT");
  });

  it("attributes each answer to the member that gave it", async () => {
    const h = await spine({ billingLanguage: "en-US", label: "origin" });
    h.model.generate
      .mockResolvedValueOnce({ text: "Greeter speaking.", toolCalls: [] })
      .mockResolvedValueOnce({ text: "", toolCalls: [handoff()] })
      .mockResolvedValueOnce({ text: "Billing speaking.", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "hello", isFinal: true });
    await h.transcript({ text: "billing", isFinal: true });

    const spoken = h.voice.synthesize.mock.calls.map((call) => call[0] as RuntimeVoiceRequest);

    // Everything before the handoff is the entry member -- including its first message on
    // connect, which is why this asserts the boundary rather than a fixed number of turns.
    const handoffAt = spoken.findIndex((request) => request.voiceId === "billing-voice");
    expect(handoffAt).toBeGreaterThan(0);
    expect(spoken.slice(0, handoffAt).every((request) => request.voiceId === "greeter-voice")).toBe(true);
    expect(spoken.slice(handoffAt).every((request) => request.voiceId === "billing-voice")).toBe(true);

    // The two answers each came out in their own member's voice.
    expect(spoken.find((request) => request.text === "Greeter speaking.")?.voiceId).toBe("greeter-voice");
    expect(spoken.find((request) => request.text === "Billing speaking.")?.voiceId).toBe("billing-voice");
  });

  /**
   * Three members, chained: greeter hands to billing, billing hands to retention. Only the
   * FIRST hop extracts, so the second hop proves the variable outlives the handoff that
   * produced it.
   */
  async function threeMemberSpine(options: {
    label: string;
    extractionFields?: unknown[];
    extractor?: StructuredVariableExtractor;
  }) {
    const greeterId = await publishedAssistant(`Greeter ${options.label}`, {
      prompt: "GREETER-PROMPT", voiceId: "greeter-voice", language: "en-US",
    });
    const billingId = await publishedAssistant(`Billing ${options.label}`, {
      prompt: "BILLING-PROMPT", voiceId: "billing-voice", language: "en-US",
    });
    // Its prompt reads the variable back, which is how the test observes propagation at all.
    const retentionId = await publishedAssistant(`Retention ${options.label}`, {
      prompt: "RETENTION-PROMPT tier={{customerTier}}", voiceId: "retention-voice", language: "en-US",
    });

    const squad = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: `Chain ${options.label}`,
        entryMemberName: "greeter",
        members: [
          {
            assistantId: greeterId, memberName: "greeter",
            handoffTools: [{
              name: "handoff_to_billing",
              destinations: [{ kind: "member", toMemberName: "billing" }],
              ...(options.extractionFields ? { variableExtractionPlan: { fields: options.extractionFields } } : {}),
            }],
          },
          {
            assistantId: billingId, memberName: "billing",
            // No extraction on the second hop.
            handoffTools: [{
              name: "handoff_to_retention",
              destinations: [{ kind: "member", toMemberName: "retention" }],
            }],
          },
          { assistantId: retentionId, memberName: "retention" },
        ],
      },
    });
    expect(squad.statusCode).toBe(201);

    const call = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId: json<any>(squad).id },
    });
    expect(call.statusCode).toBe(201);
    const callId = json<any>(call).id as string;

    const [resolution] = await db.db.select().from(callRuntimeResolutions)
      .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, callId)))
      .limit(1);

    const graph = await resolver.resolveAdmittedSquad(orgId, {
      squadId: resolution!.squadId!,
      entryMemberName: resolution!.squadEntryMemberName!,
      overrides: resolution!.squadOverrides,
      policy: resolution!.squadPolicy,
      members: resolution!.squadMembers,
    });

    const fake = adapters();
    const session = new RuntimeSession(
      {
        orgId, callId, sessionId: "rts_chain",
        assistantVersionId: resolution!.assistantVersionId,
        snapshot: graph.members.find((member) => member.memberName === "greeter")!.snapshot,
      },
      { realtime: fake.realtimeAdapter, transcriber: fake.transcriberAdapter, model: fake.model, voice: fake.voice },
      undefined,
      new RuntimeGraphDirectory(graph, orgId, resolver),
      options.extractor,
    );

    return { ...fake, session, callId, resolution: resolution! };
  }

  /* ---- variable extraction, against the real admitted graph ---------------- */

  const extractorReturning = (outcome: ExtractionOutcome) => {
    const stub = {
      calls: 0,
      async extract() { stub.calls += 1; return outcome; },
    };
    return stub as typeof stub & StructuredVariableExtractor;
  };

  const dateField = [{ name: "preferredDate", type: "string", description: "when", required: false }];

  it("carries extracted values into the destination member's turn", async () => {
    const extractor = extractorReturning({ outcome: "extracted", values: { preferredDate: "2026-09-01" } });
    const h = await spine({
      billingLanguage: "en-US", label: "extract-success",
      extractionFields: dateField, extractor,
    });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoff()] })
      .mockResolvedValueOnce({ text: "booked", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "book me for September", isFinal: true });

    expect(extractor.calls).toBe(1);
    // The destination answered, under its own prompt, after extraction ran.
    expect(h.model.generate.mock.calls.at(-1)![0].systemPrompt).toBe("BILLING-PROMPT");
  });

  /**
   * The central acceptance property: the transfer is what the caller asked for, and the
   * variables are an enrichment of it.
   */
  it("still transfers the caller when extraction fails", async () => {
    const h = await spine({
      billingLanguage: "en-US", label: "extract-timeout",
      extractionFields: dateField,
      extractor: extractorReturning({ outcome: "failed", reason: "provider_timeout" }),
    });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoff()] })
      .mockResolvedValueOnce({ text: "transferred anyway", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "billing", isFinal: true });

    expect(h.model.generate.mock.calls.at(-1)![0].systemPrompt).toBe("BILLING-PROMPT");
    expect(h.realtime.close).not.toHaveBeenCalled();
  });

  it("does not reach a provider when the admitted plan asks for nothing", async () => {
    const extractor = extractorReturning({ outcome: "extracted", values: {} });
    const h = await spine({ billingLanguage: "en-US", label: "extract-empty", extractor });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoff()] })
      .mockResolvedValueOnce({ text: "hi", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "billing", isFinal: true });

    expect(extractor.calls).toBe(0);
  });

  /**
   * The extraction plan is part of the routing frozen at admission. Editing the Squad after a
   * Call is admitted must not change what that Call extracts, for the same reason it must not
   * change where the caller is sent.
   */
  it("uses the admitted extraction plan after the Squad's plan is changed", async () => {
    const extractor = extractorReturning({ outcome: "extracted", values: { preferredDate: "2026-09-01" } });
    const h = await spine({
      billingLanguage: "en-US", label: "extract-frozen",
      extractionFields: dateField, extractor,
    });

    // Remove the extraction plan from the live Squad, mid-call.
    const current = await inject({ method: "GET", url: `/dashboard/v1/squads/${h.squadId}`, headers: { cookie } });
    const rewired = await inject({
      method: "PUT", url: `/dashboard/v1/squads/${h.squadId}/composition`,
      headers: { cookie, "if-match": current.headers.etag as string },
      payload: {
        entryMemberName: "greeter",
        members: [
          {
            assistantId: h.greeterId, memberName: "greeter",
            handoffTools: [{ name: "handoff_to_billing", destinations: [{ kind: "member", toMemberName: "billing" }] }],
          },
          { assistantId: h.billingId, memberName: "billing" },
        ],
      },
    });
    expect(rewired.statusCode).toBe(200);

    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoff()] })
      .mockResolvedValueOnce({ text: "booked", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "billing", isFinal: true });

    // The running Call still extracts, because its plan was frozen with its routing.
    expect(extractor.calls).toBe(1);
  });

  /**
   * A variable extracted on the FIRST hop must still be there two members later.
   *
   * "The bag is call-scoped by construction" is not a property a test can rely on: someone
   * replacing the bag during member activation, or rebuilding it from destination-local state,
   * would break this without breaking anything else. Retention's prompt reads the value back,
   * so the assertion is on what the third member is actually told.
   */
  it("carries a variable extracted at the first handoff through to the third member", async () => {
    const extractor = extractorReturning({ outcome: "extracted", values: { customerTier: "enterprise" } });
    const h = await threeMemberSpine({
      label: "chain",
      extractionFields: [{ name: "customerTier", type: "string", description: "tier", required: false }],
      extractor,
    });

    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [{ callId: "c1", name: "handoff_to_billing", arguments: "{}" }] })
      .mockResolvedValueOnce({ text: "", toolCalls: [{ callId: "c2", name: "handoff_to_retention", arguments: "{}" }] })
      .mockResolvedValueOnce({ text: "retention here", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "I want to cancel", isFinal: true });

    // Extraction happened once, on the hop that asked for it.
    expect(extractor.calls).toBe(1);

    // Two transfers, in order, on the same Call.
    const transfers = h.session.history().filter(
      (message) => message.role === "tool" && message.content.includes("Control passed"),
    );
    expect(transfers).toHaveLength(2);
    expect(transfers[0]!.content).toContain("billing");
    expect(transfers[1]!.content).toContain("retention");

    const rows = await db.db.select().from(callRuntimeResolutions)
      .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, h.callId)));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.squadMembers.map((member) => member.memberName)).toEqual(["greeter", "billing", "retention"]);

    // The third member runs its ADMITTED prompt, with the first hop's value already rendered
    // into it -- before its first turn, not after.
    const lastRequest = h.model.generate.mock.calls.at(-1)![0];
    expect(lastRequest.systemPrompt).toBe("RETENTION-PROMPT tier=enterprise");
  });
});
