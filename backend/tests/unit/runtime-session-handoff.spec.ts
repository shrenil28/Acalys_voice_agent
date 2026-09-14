import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type {
  RealtimeSession, RuntimeAudioFrame, RuntimeModelEvent, RuntimeModelRequest, RuntimeModelResponse,
  RuntimeToolCall, RuntimeTranscript, RuntimeVoiceRequest, TranscriberSession,
  ModelAdapter, TranscriberAdapter, VoiceAdapter,
} from "../../src/modules/runtime/runtime-adapters.js";
import type { SquadHandoffToolEntity } from "../../src/modules/squads/squad.types.js";
import type { HandoffTarget } from "../../src/modules/runtime/runtime-handoff.js";
import type { ResolvedHandoffTarget, SquadRuntimeDirectory } from "../../src/modules/runtime/runtime-squad-directory.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";
import type {
  ExtractionOutcome, StructuredVariableExtractor,
} from "../../src/modules/runtime/runtime-variable-extraction.js";
import { strictModel } from "../helpers/strict-model.js";

/**
 * A handoff on a live session.
 *
 * The decision is tested exhaustively against `planHandoff`; what matters here is the DOING --
 * that the caller ends up talking to somebody else, that the swap cannot be left half applied,
 * and that a caller who interrupts is not talked over by the member arriving.
 */

/**
 * Providers a test marks executable, as `<kind>:<provider>`, on top of the real registry.
 *
 * This deployment drives exactly one model provider and one transcriber provider, so a handoff
 * between two different EXECUTABLE ones cannot be expressed with the real registry today. The
 * adapter-following mechanism must still be proven now, before M7 adds the providers that need it.
 * Cleared after every test, so every other test judges against the real registry.
 */
const executableForTest = vi.hoisted(() => new Set<string>());
vi.mock("../../src/modules/provider-catalog/provider-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/modules/provider-catalog/provider-registry.js")>();
  return {
    ...actual,
    providerIsExecutable: (providerKey: string, kind: Parameters<typeof actual.providerIsExecutable>[1]) =>
      executableForTest.has(`${kind}:${providerKey}`) || actual.providerIsExecutable(providerKey, kind),
  };
});
afterEach(() => { executableForTest.clear(); });

const frame: RuntimeAudioFrame = { data: new Uint8Array([1]), sampleRateHz: 24_000, channels: 1 };

function snapshot(name: string, over: Partial<AssistantVersionSnapshot> = {}): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name, reusableTools: [], tools: [], files: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "m", temperature: 0, systemPrompt: `${name} prompt`, firstMessage: "", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: `${name}-voice`, name },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: { silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
    ...over,
  } as AssistantVersionSnapshot;
}

function handoffTool(over: Partial<SquadHandoffToolEntity> = {}): SquadHandoffToolEntity {
  return {
    id: "sqht_1",
    name: "handoff_to_specialist",
    defaultResultMessage: "",
    messages: [],
    rejectionPlan: { mode: "never", conditions: [], operator: "and", message: "" },
    contextEngineeringPlan: { historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all" },
    variableExtractionPlan: { fields: [] },
    variableAliases: [],
    destinations: [{
      id: "sqhd_1", kind: "member", toMemberName: "specialist", toAssistantId: "asst_2",
      toSquadId: null, entryMemberName: null, server: null, transientSquad: null,
      parameters: {}, assistantOverrides: {}, squadOverrides: {},
      contextEngineeringPlan: null, variableExtractionPlan: null,
      condition: "", message: "One moment.",
    }],
    ...over,
  };
}

function harness(options: {
  tools?: SquadHandoffToolEntity[];
  policy?: Record<string, unknown>;
  target?: ResolvedHandoffTarget | null;
  targetSnapshot?: AssistantVersionSnapshot;
  extractor?: StructuredVariableExtractor;
  model?: ReturnType<typeof strictModel>;
  entrySnapshot?: AssistantVersionSnapshot;
  handoffToolsFor?: (memberName: string) => SquadHandoffToolEntity[];
  toolOverridesFor?: (memberName: string) => AssistantVersionSnapshot["tools"];
  callVariables?: Record<string, unknown>;
  variableOverridesFor?: SquadRuntimeDirectory["variableOverridesFor"];
  factories?: {
    voiceFor?: (provider: string) => VoiceAdapter;
    modelFor?: (provider: string) => ModelAdapter;
    transcriberFor?: (provider: string) => TranscriberAdapter;
  };
} = {}) {
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  const transcriberSessions: TranscriberSession[] = [];

  const makeTranscriber = (): TranscriberSession => {
    const session: TranscriberSession = {
      onTranscript: (handler) => { transcriptHandler = handler; },
      onSpeechStart: () => undefined,
      onError: () => undefined,
      send: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    transcriberSessions.push(session);
    return session;
  };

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
    generate: vi.fn(options.model?.generate ?? (async (_input: RuntimeModelRequest, _signal: AbortSignal): Promise<RuntimeModelResponse> => ({
      text: "answer", toolCalls: [],
    }))),
  };
  const voice = { synthesize: vi.fn(async function* (_i: RuntimeVoiceRequest, _s: AbortSignal) { yield frame; }) };
  const transcriberAdapter = { open: vi.fn(async () => makeTranscriber()) };

  const resolveTarget = vi.fn(async (_target: HandoffTarget): Promise<ResolvedHandoffTarget | null> =>
    options.target === null ? null : options.target ?? {
      memberName: "specialist",
      snapshot: options.targetSnapshot ?? snapshot("specialist"),
      enteredSquad: false,
    });

  const directory: SquadRuntimeDirectory = {
    entryMemberName: () => "greeter",
    handoffToolsFor: (memberName) => options.handoffToolsFor?.(memberName) ?? options.tools ?? [handoffTool()],
    toolOverridesFor: (memberName) => options.toolOverridesFor?.(memberName) ?? [],
    ...(options.variableOverridesFor ? { variableOverridesFor: options.variableOverridesFor } : {}),
    policy: () => options.policy ?? {},
    resolveTarget,
  };

  const session = new RuntimeSession(
    {
      orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "v1",
      snapshot: options.entrySnapshot ?? snapshot("greeter"),
      assistantOverrides: { variableValues: options.callVariables ?? {} },
    },
    { realtime: { open: vi.fn(async () => realtime) }, transcriber: transcriberAdapter, model, voice, ...(options.factories ?? {}) },
    undefined,
    directory,
    options.extractor,
  );

  return {
    session, model, voice, realtime, transcriberAdapter, transcriberSessions, resolveTarget,
    transcript: (value: RuntimeTranscript) => transcriptHandler(value),
  };
}

const handoffCall = (): RuntimeToolCall => ({ callId: "c1", name: "handoff_to_specialist", arguments: "{}" });

describe("a handoff on a live session", () => {
  it.each([99, 100])("accepts an effective set of %i model tools", (effectiveCount) => {
    const baseCount = effectiveCount - 1; // The harness contributes one executable handoff.
    const tools = Array.from({ length: baseCount }, (_, index) => ({
      type: "endCall" as const,
      name: `Tool ${index}`,
      description: "",
      enabled: true,
      functionName: `tool_${index}`,
    }));
    const h = harness({ entrySnapshot: snapshot("greeter", { tools }) });
    const effective = (h.session as unknown as { effectiveTurnTools(): { tools: { definitions: unknown[] } } }).effectiveTurnTools();
    expect(effective.tools.definitions).toHaveLength(effectiveCount);
  });

  it("declares a handoff handoff-gated, since it can be refused, and keeps other Tools' declared policies", () => {
    // The realtime tool/speech invariant: "I'll transfer you now" is a claim the handoff's result
    // decides, so words beside it may play only after that result.
    const h = harness({
      entrySnapshot: snapshot("greeter", {
        tools: [{ type: "endCall" as const, name: "End Call", description: "", enabled: true, functionName: "hang_up" }],
      }),
    });
    const effective = (h.session as unknown as {
      effectiveTurnTools(): { tools: { speechPolicy(name: string): string | undefined } };
    }).effectiveTurnTools();
    expect(effective.tools.speechPolicy("handoff_to_specialist")).toBe("handoff-gated");
    expect(effective.tools.speechPolicy("hang_up")).toBe("safe-preamble");
    expect(effective.tools.speechPolicy("never_advertised")).toBeUndefined();
  });

  it("rejects an effective set one tool beyond the limit", () => {
    const tools = Array.from({ length: 100 }, (_, index) => ({
      type: "endCall" as const,
      name: `Tool ${index}`,
      description: "",
      enabled: true,
      functionName: `tool_${index}`,
    }));
    const h = harness({ entrySnapshot: snapshot("greeter", { tools }) });
    expect(() => (h.session as unknown as { effectiveTurnTools(): unknown }).effectiveTurnTools())
      .toThrow(/exceeds the limit of 100/);
  });

  it("advertises the frozen handoff tool before the model calls it", async () => {
    const model = strictModel();
    model.calls("handoff_to_specialist");
    model.says("specialist here");
    const h = harness({ model });

    await h.session.start();
    await h.transcript({ text: "I need billing", isFinal: true });

    expect(model.advertised(0)).toContain("handoff_to_specialist");
    expect(h.resolveTarget).toHaveBeenCalledOnce();
    expect(model.requests[1]?.systemPrompt).toBe("specialist prompt");
  });

  it("advertises base and appended tools together", async () => {
    const base = { type: "endCall", name: "Base", description: "base", enabled: true, functionName: "base_tool" } as const;
    const appended = { type: "endCall", name: "Appended", description: "appended", enabled: true, functionName: "appended_tool" } as const;
    const model = strictModel();
    model.says("hello");
    const h = harness({
      model,
      entrySnapshot: snapshot("greeter", { tools: [base] }),
      toolOverridesFor: () => [appended],
    });

    await h.session.start();
    await h.transcript({ text: "hello", isFinal: true });

    expect(model.advertised(0)).toEqual(expect.arrayContaining([
      "base_tool", "appended_tool", "handoff_to_specialist",
    ]));
  });

  it("switches to the arriving member's tools without retaining the outgoing member's", async () => {
    const aOnly = { type: "endCall", name: "A only", description: "A", enabled: true, functionName: "a_only" } as const;
    const bOnly = { type: "endCall", name: "B only", description: "B", enabled: true, functionName: "b_only" } as const;
    const model = strictModel();
    model.calls("handoff_to_specialist");
    model.says("specialist here");
    const h = harness({
      model,
      entrySnapshot: snapshot("greeter", { tools: [aOnly] }),
      targetSnapshot: snapshot("specialist", { tools: [bOnly] }),
      handoffToolsFor: (memberName) => memberName === "greeter" ? [handoffTool()] : [],
    });

    await h.session.start();
    await h.transcript({ text: "billing", isFinal: true });

    expect(model.advertised(0)).toEqual(expect.arrayContaining(["a_only", "handoff_to_specialist"]));
    expect(model.advertised(1)).toEqual(["b_only"]);
    expect(model.requests[1]?.systemPrompt).toBe("specialist prompt");
  });

  it("advertises and honors a required selector for multiple destinations", async () => {
    const second = {
      ...handoffTool().destinations[0]!, id: "sqhd_2", toMemberName: "sales", toAssistantId: "asst_3",
    };
    const tool = handoffTool({ destinations: [handoffTool().destinations[0]!, second] });
    const model = strictModel();
    model.calls("handoff_to_specialist", JSON.stringify({ destination: "sales" }));
    model.says("sales here");
    const h = harness({ model, tools: [tool] });

    await h.session.start();
    await h.transcript({ text: "sales", isFinal: true });

    expect(model.requests[0]?.tools?.find((definition) => definition.name === tool.name)?.parameters)
      .toMatchObject({ required: ["destination"], properties: { destination: { enum: ["specialist", "sales"] } } });
    expect(h.resolveTarget).toHaveBeenCalledWith(expect.objectContaining({ memberName: "sales" }));
  });

  it("moves the caller to the new member, who answers next", async () => {
    const h = harness();
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "specialist here", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "I need billing", isFinal: true });

    expect(h.resolveTarget).toHaveBeenCalledOnce();
    // The turn continues under the NEW member's prompt, which is the whole point.
    expect(h.model.generate.mock.calls[1]![0].systemPrompt).toBe("specialist prompt");
    // And speaks in the new member's voice.
    expect(h.voice.synthesize).toHaveBeenCalledWith(
      expect.objectContaining({ text: "specialist here", voiceId: "specialist-voice" }),
      expect.any(AbortSignal),
    );
  });

  it("says goodbye before the transfer and hello after", async () => {
    const h = harness({
      tools: [handoffTool({
        messages: [
          { type: "request-start", variants: [{ contentMode: "custom", content: "Putting you through.", blocking: true, language: "" }] },
          { type: "request-complete", variants: [{ contentMode: "custom", content: "Hello, billing here.", blocking: false, language: "" }] },
        ],
      })],
    });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "how can I help", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "billing please", isFinal: true });

    const spoken = h.voice.synthesize.mock.calls.map((call) => (call[0] as RuntimeVoiceRequest).text);
    expect(spoken.slice(0, 2)).toEqual(["Putting you through.", "Hello, billing here."]);
  });

  it("never speaks or records the words beside a handoff call that succeeded", async () => {
    // Ownership has moved by the time the tool loop returns: speaking them now would be the source's
    // commitment in the destination's voice and turn.
    const h = harness({});
    h.model.generate
      .mockResolvedValueOnce({ text: "I'm transferring you now.", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "specialist here", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "billing please", isFinal: true });

    const spoken = h.voice.synthesize.mock.calls.map((call) => (call[0] as RuntimeVoiceRequest).text);
    expect(spoken).not.toContain("I'm transferring you now.");
    expect(spoken).toContain("specialist here");
    expect(h.session.history().some((message) => message.content === "I'm transferring you now.")).toBe(false);
  });

  it("discards the words beside a handoff call that failed, and the source talks around the error", async () => {
    const h = harness({ target: null });
    h.model.generate
      .mockResolvedValueOnce({ text: "I'm transferring you now.", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "I can still help you here.", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "billing please", isFinal: true });

    const spoken = h.voice.synthesize.mock.calls.map((call) => (call[0] as RuntimeVoiceRequest).text);
    expect(spoken).not.toContain("I'm transferring you now.");
    expect(spoken).toContain("I can still help you here.");
    expect(h.session.history().some((message) => message.content === "I'm transferring you now.")).toBe(false);
  });

  describe("handoff speech: preamble, gate and lifecycle lines", () => {
    const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
    const spoken = (h: ReturnType<typeof harness>) =>
      h.voice.synthesize.mock.calls.map((call) => call[0] as RuntimeVoiceRequest);
    const texts = (h: ReturnType<typeof harness>) => spoken(h).map((request) => request.text);
    const variant = (content: string) => ({ contentMode: "custom", content, blocking: false, language: "" });
    const specialist = (): ResolvedHandoffTarget => ({ memberName: "specialist", snapshot: snapshot("specialist"), enteredSquad: false });

    /** Streams `first` for the source's turn, then `rest` for every later model turn. */
    function streamTurns(h: ReturnType<typeof harness>, first: RuntimeModelEvent[], rest: RuntimeModelEvent[]) {
      let calls = 0;
      const stream = vi.fn(async function* (_input: RuntimeModelRequest, _signal: AbortSignal): AsyncIterable<RuntimeModelEvent> {
        calls += 1;
        for (const event of calls === 1 ? first : rest) yield event;
      });
      Object.assign(h.model, { stream });
      return stream;
    }

    it("streams a preamble while a handoff is only advertised, and plays no model words after the call", async () => {
      const h = harness({});
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let calls = 0;
      Object.assign(h.model, {
        stream: vi.fn(async function* (): AsyncIterable<RuntimeModelEvent> {
          calls += 1;
          if (calls > 1) { yield { type: "text", text: "specialist here" }; return; }
          yield { type: "text", text: "One moment, let me look at that. " };
          await released;
          yield { type: "tool_call", call: handoffCall() };
          yield { type: "text", text: "I'm transferring you now, it was lovely to chat." };
        }),
      });
      await h.session.start();
      const turn = h.transcript({ text: "billing please", isFinal: true });

      // An advertised handoff does not hold the turn: the preamble plays before the model finishes.
      await vi.waitFor(() => expect(h.realtime.publishAudio).toHaveBeenCalled());
      release();
      await turn;

      expect(h.model.generate).not.toHaveBeenCalled();
      expect(texts(h)).toEqual(["One moment, let me look at that.", "specialist here"]);
      expect(spoken(h)[0]!.voiceId).toBe("greeter-voice");
      const assistant = h.session.history().filter((message) => message.role === "assistant").map((message) => message.content);
      expect(assistant).toContain("One moment, let me look at that.");
      expect(assistant.some((content) => content.includes("transferring"))).toBe(false);
    });

    it("discards the unfinished tail read before the call, since it never played", async () => {
      const h = harness({});
      streamTurns(h, [
        { type: "text", text: "Sure thing, one moment please. And billing will" },
        { type: "tool_call", call: handoffCall() },
      ], [{ type: "text", text: "specialist here" }]);
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });

      expect(texts(h)).toEqual(["Sure thing, one moment please.", "specialist here"]);
    });

    it("holds a transfer announcement made before the call, and drops it once the handoff is selected", async () => {
      const h = harness({});
      streamTurns(h, [
        { type: "text", text: "I'm transferring you to a specialist now. " },
        { type: "tool_call", call: handoffCall() },
      ], [{ type: "text", text: "specialist here" }]);
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });

      expect(texts(h)).toEqual(["specialist here"]);
      expect(h.session.history().some((message) => message.content.includes("transferring"))).toBe(false);
    });

    it("releases a held announcement when no handoff was selected after all", async () => {
      const h = harness({});
      streamTurns(h, [
        { type: "text", text: "I can't connect you to billing today. " },
        { type: "text", text: "But I can take a message for them." },
      ], []);
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });

      expect(texts(h)).toEqual(["I can't connect you to billing today.", "But I can take a message for them."]);
      expect(h.session.history().filter((message) => message.role === "assistant").map((message) => message.content))
        .toEqual(["I can't connect you to billing today. But I can take a message for them."]);
    });

    it("speaks the failure line as the member still holding the call, then lets that member carry on", async () => {
      const h = harness({
        target: null,
        tools: [handoffTool({ messages: [
          { type: "request-failed", variants: [variant("They're unavailable right now.")] },
          { type: "request-complete", variants: [variant("Hello, billing here.")] },
        ] })],
      });
      h.model.generate
        .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
        .mockResolvedValueOnce({ text: "I can still help you here.", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });

      expect(texts(h)).toEqual(["They're unavailable right now.", "I can still help you here."]);
      expect(spoken(h).every((request) => request.voiceId === "greeter-voice")).toBe(true);
    });

    it("keeps a silent failure silent, and the source still answers", async () => {
      const h = harness({
        target: null,
        tools: [handoffTool({ messages: [
          { type: "request-failed", variants: [{ contentMode: "none", content: "", blocking: false, language: "" }] },
        ] })],
      });
      h.model.generate
        .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
        .mockResolvedValueOnce({ text: "I can still help you here.", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });

      expect(texts(h)).toEqual(["I can still help you here."]);
    });

    it("never speaks the failure line when the transfer succeeds", async () => {
      const h = harness({
        tools: [handoffTool({ messages: [
          { type: "request-failed", variants: [variant("They're unavailable right now.")] },
          { type: "request-complete", variants: [variant("Hello, billing here.")] },
        ] })],
      });
      h.model.generate
        .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
        .mockResolvedValueOnce({ text: "how can I help", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });

      expect(texts(h)).toEqual(["Hello, billing here.", "how can I help"]);
    });

    it("says the delayed line as the source when the transfer is slow, and finishes it before ownership moves", async () => {
      const DELAYED = "Still connecting, thanks for waiting.";
      const h = harness({
        tools: [handoffTool({ messages: [
          { type: "request-response-delayed", timingMilliseconds: 5, variants: [variant(DELAYED)] },
          { type: "request-complete", variants: [variant("Hello, billing here.")] },
        ] })],
      });
      const timeline: string[] = [];
      // The delayed line's first frame is published at once (its playout has begun), then it runs on.
      h.voice.synthesize.mockImplementation(async function* (request: RuntimeVoiceRequest) {
        timeline.push(`start:${request.text}`);
        yield frame;
        if (request.text === DELAYED) { await sleep(80); yield frame; }
        timeline.push(`end:${request.text}`);
      });
      h.resolveTarget.mockImplementationOnce(async () => { await sleep(30); return specialist(); });
      h.model.generate
        .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
        .mockResolvedValueOnce({ text: "how can I help", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });

      expect(spoken(h).find((request) => request.text === DELAYED)?.voiceId).toBe("greeter-voice");
      // Both members can never be heard at once: the holding line ends before the arrival speaks.
      expect(timeline.indexOf(`end:${DELAYED}`)).toBeGreaterThanOrEqual(0);
      expect(timeline.indexOf(`end:${DELAYED}`)).toBeLessThan(timeline.indexOf("start:Hello, billing here."));
    });

    it("never speaks the delayed line once the transfer has committed in time", async () => {
      const h = harness({
        tools: [handoffTool({ messages: [
          { type: "request-response-delayed", timingMilliseconds: 20, variants: [variant("Still connecting.")] },
        ] })],
      });
      h.model.generate
        .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
        .mockResolvedValueOnce({ text: "how can I help", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });
      await sleep(60);

      // No source audio may begin after ownership commits: the armed line was cancelled.
      expect(texts(h)).toEqual(["how can I help"]);
    });

    it("finishes a delayed line already playing before the failure line starts", async () => {
      const DELAYED = "Still connecting, thanks for waiting.";
      const FAILED = "They're unavailable right now.";
      const h = harness({
        tools: [handoffTool({ messages: [
          { type: "request-response-delayed", timingMilliseconds: 5, variants: [variant(DELAYED)] },
          { type: "request-failed", variants: [variant(FAILED)] },
        ] })],
      });
      const timeline: string[] = [];
      // Playout of the delayed line has begun (first frame published) before the transfer fails.
      h.voice.synthesize.mockImplementation(async function* (request: RuntimeVoiceRequest) {
        timeline.push(`start:${request.text}`);
        yield frame;
        if (request.text === DELAYED) { await sleep(80); yield frame; }
        timeline.push(`end:${request.text}`);
      });
      h.resolveTarget.mockImplementationOnce(async () => { await sleep(30); return null; });
      h.model.generate
        .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
        .mockResolvedValueOnce({ text: "I can still help you here.", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });

      expect(timeline.indexOf(`end:${DELAYED}`)).toBeGreaterThanOrEqual(0);
      expect(timeline.indexOf(`end:${DELAYED}`)).toBeLessThan(timeline.indexOf(`start:${FAILED}`));
    });

    /**
     * The delayed line's timer has fired and synthesis is under way, but no frame is published yet
     * when the transfer resolves. Nothing of it may ever be heard, on success or failure.
     */
    describe("a transfer that resolves before the delayed line's playout begins", () => {
      const DELAYED = "Still connecting, thanks for waiting.";

      function slowFirstFrame(h: ReturnType<typeof harness>) {
        const published: string[] = [];
        h.voice.synthesize.mockImplementation(async function* (request: RuntimeVoiceRequest) {
          if (request.text === DELAYED) await sleep(80);
          yield frame;
          published.push(request.text);
        });
        return published;
      }

      it("suppresses the line when the transfer commits first", async () => {
        const h = harness({
          tools: [handoffTool({ messages: [
            { type: "request-response-delayed", timingMilliseconds: 5, variants: [variant(DELAYED)] },
            { type: "request-complete", variants: [variant("Hello, billing here.")] },
          ] })],
        });
        const published = slowFirstFrame(h);
        h.resolveTarget.mockImplementationOnce(async () => { await sleep(30); return specialist(); });
        h.model.generate
          .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
          .mockResolvedValueOnce({ text: "how can I help", toolCalls: [] });
        await h.session.start();
        await h.transcript({ text: "billing please", isFinal: true });
        await sleep(120);

        // Synthesis had started (the timer fired) -- so this is suppression, not a timer that never fired.
        expect(texts(h)).toContain(DELAYED);
        expect(published).not.toContain(DELAYED);
        expect(published).toEqual(["Hello, billing here.", "how can I help"]);
      });

      it("suppresses the line when the transfer fails first, and only the failure line plays", async () => {
        const h = harness({
          tools: [handoffTool({ messages: [
            { type: "request-response-delayed", timingMilliseconds: 5, variants: [variant(DELAYED)] },
            { type: "request-failed", variants: [variant("They're unavailable right now.")] },
          ] })],
        });
        const published = slowFirstFrame(h);
        h.resolveTarget.mockImplementationOnce(async () => { await sleep(30); return null; });
        h.model.generate
          .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
          .mockResolvedValueOnce({ text: "I can still help you here.", toolCalls: [] });
        await h.session.start();
        await h.transcript({ text: "billing please", isFinal: true });
        await sleep(120);

        expect(texts(h)).toContain(DELAYED);
        expect(published).toEqual(["They're unavailable right now.", "I can still help you here."]);
      });
    });

    it("cancels the delayed line when the transfer fails, and speaks only the failure line", async () => {
      const h = harness({
        tools: [handoffTool({ messages: [
          { type: "request-response-delayed", timingMilliseconds: 60, variants: [variant("Still connecting.")] },
          { type: "request-failed", variants: [variant("They're unavailable right now.")] },
        ] })],
      });
      h.resolveTarget.mockImplementationOnce(async () => { await sleep(20); return null; });
      h.model.generate
        .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
        .mockResolvedValueOnce({ text: "I can still help you here.", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });
      await sleep(100);

      expect(texts(h)).toEqual(["They're unavailable right now.", "I can still help you here."]);
    });
  });

  /**
   * M2F: after a handoff the arriving member is driven through its OWN providers. The entry member's
   * adapters were built for the entry member's providers; asking them for another provider's voice id
   * or model name fails mid-call, or synthesizes through the wrong engine.
   */
  describe("adapters follow the active member", () => {
    it("speaks through the arriving member's own voice provider, not the entry member's", async () => {
      const deepgramVoice: VoiceAdapter = { synthesize: vi.fn(async function* (_input: RuntimeVoiceRequest, _signal: AbortSignal) { yield frame; }) };
      const voiceFor = vi.fn((provider: string) => {
        if (provider !== "deepgram") throw new Error(`no adapter expected for ${provider}`);
        return deepgramVoice;
      });
      const h = harness({
        targetSnapshot: snapshot("specialist", { voice: { provider: "deepgram", voiceId: "thalia", name: "Thalia" } }),
        factories: { voiceFor },
      });
      h.model.generate
        .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
        .mockResolvedValueOnce({ text: "specialist here", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });

      expect(voiceFor).toHaveBeenCalledWith("deepgram");
      expect(deepgramVoice.synthesize).toHaveBeenCalledWith(
        expect.objectContaining({ text: "specialist here", voiceId: "thalia" }), expect.any(AbortSignal),
      );
      expect(h.voice.synthesize.mock.calls.map((call) => (call[0] as RuntimeVoiceRequest).text)).not.toContain("specialist here");
    });

    it("asks the arriving member's own model provider", async () => {
      const otherModel = { generate: vi.fn(async (): Promise<RuntimeModelResponse> => ({ text: "specialist model here", toolCalls: [] })) };
      const modelFor = vi.fn((_provider: string) => otherModel);
      executableForTest.add("model:anthropic");
      const target = snapshot("specialist");
      target.model = { ...target.model, provider: "anthropic" };
      const h = harness({ targetSnapshot: target, factories: { modelFor } });
      h.model.generate.mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] });
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });

      expect(modelFor).toHaveBeenCalledWith("anthropic");
      expect(otherModel.generate).toHaveBeenCalledTimes(1);
      expect(h.model.generate).toHaveBeenCalledTimes(1);
    });

    it("reopens transcription through the arriving member's own transcriber provider", async () => {
      const otherSession: TranscriberSession = {
        onTranscript: () => undefined, onSpeechStart: () => undefined, onError: () => undefined,
        send: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
      };
      const otherTranscriber: TranscriberAdapter = { open: vi.fn(async () => otherSession) };
      const transcriberFor = vi.fn((_provider: string) => otherTranscriber);
      executableForTest.add("transcriber:gladia");
      const target = snapshot("specialist");
      // ONLY the provider differs -- same model and language -- so the reopen is decided by the
      // provider change itself, not carried along by a model change.
      target.transcriber = { provider: "gladia", model: "nova", language: "en-US" };
      const h = harness({ targetSnapshot: target, factories: { transcriberFor } });
      h.model.generate
        .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
        .mockResolvedValueOnce({ text: "specialist here", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });

      expect(transcriberFor).toHaveBeenCalledWith("gladia");
      expect(otherTranscriber.open).toHaveBeenCalledWith(expect.objectContaining({ model: "nova" }), expect.any(AbortSignal));
      expect(h.transcriberAdapter.open).toHaveBeenCalledTimes(1);
    });

    it("fails a handoff to a destination this deployment cannot run, and the source carries on", async () => {
      const h = harness({
        targetSnapshot: snapshot("specialist", { voice: { provider: "cartesia", voiceId: "v", name: "V" } }),
        tools: [handoffTool({ messages: [
          { type: "request-failed", variants: [{ contentMode: "custom", content: "They're unavailable right now.", blocking: false, language: "" }] },
        ] })],
      });
      h.model.generate
        .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
        .mockResolvedValueOnce({ text: "I can still help you here.", toolCalls: [] });
      await h.session.start();
      await h.transcript({ text: "billing please", isFinal: true });

      expect(h.voice.synthesize.mock.calls.map((call) => (call[0] as RuntimeVoiceRequest).text))
        .toEqual(["They're unavailable right now.", "I can still help you here."]);
      expect(h.session.history().find((message) => message.role === "tool")).toMatchObject({ isError: true });
      // The source member still holds the call.
      expect(h.model.generate.mock.calls[1]![0].systemPrompt).toBe("greeter prompt");
    });
  });

  it("does not drop the call when the target is gone", async () => {
    // A member that no longer exists is a failed handoff the assistant can talk around.
    const h = harness({ target: null });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "sorry, I cannot transfer you", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "billing please", isFinal: true });

    expect(h.realtime.close).not.toHaveBeenCalled();
    const toolResult = h.session.history().find((message) => message.role === "tool");
    expect(toolResult?.isError).toBe(true);
  });

  it("keeps listening on the same stream when the new member hears the same way", async () => {
    // Rebuilding an identical transcriber would put a silent gap in the conversation.
    const h = harness();
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "hi", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "billing", isFinal: true });

    expect(h.transcriberAdapter.open).toHaveBeenCalledOnce();
  });

  it("reopens transcription when the new member listens in another language", async () => {
    const h = harness({
      targetSnapshot: snapshot("specialist", {
        transcriber: { provider: "deepgram", model: "nova", language: "es-ES" },
      } as Partial<AssistantVersionSnapshot>),
    });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "hola", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "espanol", isFinal: true });

    expect(h.transcriberAdapter.open).toHaveBeenCalledTimes(2);
    const reopened = h.transcriberAdapter.open.mock.calls[1] as unknown as [{ language: string }];
    expect(reopened[0]).toMatchObject({ language: "es-ES" });
    // The old stream is closed, not leaked.
    expect(h.transcriberSessions[0]!.close).toHaveBeenCalled();
  });

  it("stops the chain at the operator's limit and stays with the current member", async () => {
    const h = harness({ policy: { maxHandoffsPerCall: 1 } });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "I will stay with you", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "transfer me", isFinal: true });

    // One transfer happened; the second was refused rather than performed.
    expect(h.resolveTarget).toHaveBeenCalledOnce();
    expect(h.realtime.close).not.toHaveBeenCalled();
  });

  it("refuses the handoff when the rejection conditions hold", async () => {
    const h = harness({
      tools: [handoffTool({
        rejectionPlan: {
          mode: "on-condition", operator: "and", message: "I can help with that myself.",
          conditions: [{ kind: "regex", pattern: "billing", role: "user", position: "any", negate: false }],
        },
      })],
    });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "let me look", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "billing please", isFinal: true });

    expect(h.resolveTarget).not.toHaveBeenCalled();
    const spoken = h.voice.synthesize.mock.calls.map((call) => (call[0] as RuntimeVoiceRequest).text);
    expect(spoken).toContain("I can help with that myself.");
  });
});

describe("variable extraction during a handoff", () => {
  const withPlan = (fields: unknown[]) => handoffTool({
    variableExtractionPlan: { fields },
  });

  const extractorReturning = (outcome: ExtractionOutcome): StructuredVariableExtractor & {
    calls: number; lastTranscript: unknown[];
  } => {
    const stub = {
      calls: 0,
      lastTranscript: [] as unknown[],
      async extract(request: { transcript: readonly unknown[] }) {
        stub.calls += 1;
        stub.lastTranscript = [...request.transcript];
        return outcome;
      },
    };
    return stub;
  };

  const dateField = [{ name: "preferredDate", type: "string", description: "when", required: false }];

  /** The destination's first turn must already be able to use what was extracted. */
  it("puts extracted values in front of the destination's very first turn", async () => {
    const extractor = extractorReturning({ outcome: "extracted", values: { preferredDate: "2026-09-01" } });
    const h = harness({ tools: [withPlan(dateField)], extractor });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "booked", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "book me in September", isFinal: true });

    expect(extractor.calls).toBe(1);
    // Extraction ran BEFORE the destination generated: had it run after, the member would
    // already have greeted the caller without the value.
    expect(h.model.generate).toHaveBeenCalledTimes(2);
  });

  it("carries call input, handoff arguments, extraction and aliases into the destination and artifact", async () => {
    const entry = snapshot("greeter", { model: {
      ...snapshot("greeter").model,
      systemPrompt: "Welcome to {{companyName}} ({{customerTier}}).",
    } });
    const target = snapshot("scheduler", { model: {
      ...snapshot("scheduler").model,
      systemPrompt: "Book {{fullName}} at {{companyName}} on {{appointmentDate}} {{appointmentTime}} for {{intent}}.",
    } });
    const tool = withPlan([
      { name: "firstName", type: "string", description: "first name", required: true },
      { name: "lastName", type: "string", description: "last name", required: true },
      { name: "appointmentDate", type: "string", description: "date", required: true },
      { name: "appointmentTime", type: "string", description: "time", required: true },
    ]);
    tool.parameters = {
      type: "object",
      properties: { destination: { type: "string" }, intent: { type: "string" } },
      required: ["destination", "intent"],
      additionalProperties: false,
    };
    tool.variableAliases = [{ name: "fullName", expression: "{{firstName}} {{lastName}}" }];
    const extractor = extractorReturning({
      outcome: "extracted",
      values: { firstName: "Jane", lastName: "Doe", appointmentDate: "2026-09-01", appointmentTime: "10:30" },
    });
    const h = harness({
      tools: [tool], extractor, entrySnapshot: entry, targetSnapshot: target,
      callVariables: { companyName: "Acalys", customerTier: "Premium" },
    });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [{ ...handoffCall(), arguments: '{"intent":"schedule","destination":"specialist"}' }] })
      .mockResolvedValueOnce({ text: "booked", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "I am Jane Doe and want September first at 10:30", isFinal: true });

    expect(h.model.generate.mock.calls[0]![0].systemPrompt).toBe("Welcome to Acalys (Premium).");
    expect(h.model.generate.mock.calls[1]![0].systemPrompt)
      .toBe("Book Jane Doe at Acalys on 2026-09-01 10:30 for schedule.");
    expect(h.session.variableValues()).toMatchObject({
      companyName: "Acalys", customerTier: "Premium", intent: "schedule", fullName: "Jane Doe",
      appointmentDate: "2026-09-01", appointmentTime: "10:30",
    });
    expect(entry.model.systemPrompt).toContain("{{companyName}}");
    expect(target.model.systemPrompt).toContain("{{fullName}}");
  });

  it("does not call a provider when the plan asks for nothing", async () => {
    const extractor = extractorReturning({ outcome: "extracted", values: {} });
    const h = harness({ tools: [handoffTool()], extractor });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "hi", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "billing", isFinal: true });

    // An empty plan is a no-op: a model round trip to extract zero fields is pure cost.
    expect(extractor.calls).toBe(0);
  });

  /**
   * The central acceptance property. The transfer is what the caller asked for; the variables
   * are an enrichment of it, so every provider failure must leave the handoff intact.
   */
  it("completes the handoff whatever the provider does", async () => {
    const failures: ExtractionOutcome[] = [
      { outcome: "failed", reason: "provider_timeout" },
      { outcome: "failed", reason: "provider_rate_limited" },
      { outcome: "failed", reason: "provider_unavailable" },
      { outcome: "failed", reason: "provider_error" },
      { outcome: "failed", reason: "malformed_output" },
      { outcome: "extracted", values: null as unknown as Record<string, unknown> },
      { outcome: "extracted", values: [] as unknown as Record<string, unknown> },
      { outcome: "extracted", values: "text" as unknown as Record<string, unknown> },
      // Right shape, wrong type for the declared field.
      { outcome: "extracted", values: { preferredDate: 42 } },
    ];

    for (const outcome of failures) {
      const h = harness({ tools: [withPlan(dateField)], extractor: extractorReturning(outcome) });
      h.model.generate
        .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
        .mockResolvedValueOnce({ text: "still transferred", toolCalls: [] });

      await h.session.start();
      await h.transcript({ text: "billing", isFinal: true });

      // The caller reached the destination, and nothing dropped.
      expect(h.resolveTarget, JSON.stringify(outcome)).toHaveBeenCalledOnce();
      expect(h.realtime.close, JSON.stringify(outcome)).not.toHaveBeenCalled();
      expect(h.session.history().at(-1), JSON.stringify(outcome))
        .toMatchObject({ role: "assistant", content: "still transferred" });
    }
  });

  it("survives an extractor that throws outright", async () => {
    const h = harness({
      tools: [withPlan(dateField)],
      extractor: { extract: async () => { throw new Error("provider exploded"); } },
    });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "transferred anyway", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "billing", isFinal: true });

    expect(h.resolveTarget).toHaveBeenCalledOnce();
    expect(h.realtime.close).not.toHaveBeenCalled();
  });

  /**
   * Extraction reads the CANONICAL transcript, which is a different transformation from the
   * context the destination receives. A member may deliberately withhold its own turns from
   * the next member -- the mode that exists for one which handled a card number -- and that
   * must not silently change what extraction is allowed to read.
   */
  it("reads the full transcript, not the context the destination will receive", async () => {
    const extractor = extractorReturning({ outcome: "extracted", values: {} });
    const h = harness({
      tools: [withPlan(dateField, )],
      extractor,
    });
    h.model.generate
      .mockResolvedValueOnce({ text: "noted", toolCalls: [] })
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "done", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "my card is 4111", isFinal: true });
    await h.transcript({ text: "now transfer me", isFinal: true });

    const seen = JSON.stringify(extractor.lastTranscript);
    expect(seen).toContain("4111");
    expect(seen).toContain("now transfer me");
  });
});

/**
 * The directory hands the session variable layers "in increasing precedence order", and two of
 * those layers legitimately share a source: a Squad declares `variables` and also carries a
 * global `membersOverrides`, both SQUAD_OVERRIDE. Keying the per-layer idempotency guard by
 * source alone collapses them into one operation, so every later layer is dropped as a replay.
 * That silently reverses Vapi's documented member-then-global precedence, which is why the
 * ordering is asserted here rather than left to the merge rule in the bag.
 */
describe("entry variable override precedence", () => {
  const layers = (over: Record<string, Record<string, unknown>> = {}) => () => [
    { source: "SQUAD_OVERRIDE" as const, values: { tier: "declared", declaredOnly: "kept", ...over.declared } },
    { source: "MEMBER_OVERRIDE" as const, values: { tier: "member", memberOnly: "kept", ...over.member } },
    { source: "SQUAD_OVERRIDE" as const, values: { tier: "global", globalOnly: "kept", ...over.global } },
  ];

  it("applies every layer, with the global Squad override winning over the member override", () => {
    const h = harness({ variableOverridesFor: layers() });

    expect(h.session.variableValues()).toMatchObject({
      tier: "global",
      declaredOnly: "kept",
      memberOnly: "kept",
      globalOnly: "kept",
    });
  });

  it("lets a call-level variableValues win over every configured layer", () => {
    const h = harness({ variableOverridesFor: layers(), callVariables: { tier: "call" } });

    expect(h.session.variableValues().tier).toBe("call");
  });

  it("keeps a falsey layer value rather than falling back to the layer beneath it", () => {
    const h = harness({
      variableOverridesFor: layers({ global: { tier: "", zero: 0, off: false } }),
    });

    expect(h.session.variableValues()).toMatchObject({ tier: "", zero: 0, off: false });
  });
});

/**
 * The same layer-collision risk exists at a handoff: a Squad destination contributes the
 * target member's own layers plus the destination's `squadOverrides` and `assistantOverrides`,
 * so SQUAD_OVERRIDE and MEMBER_OVERRIDE each appear more than once in one resolved target.
 */
describe("destination variable override precedence", () => {
  it("applies every destination layer in order instead of collapsing repeated sources", async () => {
    const h = harness({
      target: {
        memberName: "specialist",
        snapshot: snapshot("specialist"),
        enteredSquad: true,
        variableOverrides: [
          { source: "SQUAD_OVERRIDE", values: { tier: "target-declared", a: "1" } },
          { source: "MEMBER_OVERRIDE", values: { tier: "target-member", b: "2" } },
          { source: "SQUAD_OVERRIDE", values: { tier: "destination-squad", c: "3" } },
          { source: "MEMBER_OVERRIDE", values: { tier: "destination-assistant", d: "4" } },
        ],
      },
    });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "here", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "transfer me", isFinal: true });

    expect(h.session.variableValues()).toMatchObject({
      tier: "destination-assistant", a: "1", b: "2", c: "3", d: "4",
    });
  });

  /**
   * A Liquid string configured in a destination's static `variableValues` stays literal --
   * Vapi does not resolve it at handoff time, so resolving it here would leak a real caller
   * number into a value an operator wrote as a placeholder.
   */
  it("keeps a Liquid string in a destination override literal", async () => {
    const h = harness({
      target: {
        memberName: "specialist",
        snapshot: snapshot("specialist"),
        enteredSquad: false,
        variableOverrides: [
          { source: "MEMBER_OVERRIDE", values: { verifiedCaller: "{{ customer.number }}" } },
        ],
      },
    });
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [handoffCall()] })
      .mockResolvedValueOnce({ text: "here", toolCalls: [] });

    await h.session.start();
    await h.transcript({ text: "transfer me", isFinal: true });

    expect(h.session.variableValues().verifiedCaller).toBe("{{ customer.number }}");
  });
});
