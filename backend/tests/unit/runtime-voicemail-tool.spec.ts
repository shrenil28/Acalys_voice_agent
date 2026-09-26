import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type {
  RealtimeSession, RuntimeAudioFrame, RuntimeModelRequest, RuntimeModelResponse, RuntimeToolCall,
  RuntimeTranscript, RuntimeVoiceRequest, TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";
import type { ResolvedRuntimeTool, ResolvedVoicemailTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { voicemailRefusal } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet, runtimeToolSetIssues } from "../../src/modules/runtime/runtime-tools.js";
import { RuntimeVariableBag } from "../../src/modules/runtime/runtime-variable-bag.js";

/*
 * The voicemail Tool: the model decides a mailbox answered, the runtime leaves the configured
 * message and hangs up. Everything here is about the two ways that goes wrong for real --
 * leaving the WRONG thing on a recording nobody can retract, and leaving a line open on a
 * machine because something interrupted the message.
 */

import { randomBytes } from "node:crypto";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { parseKeyring } from "../../src/common/crypto/encryption-keyring.js";
import { TtsCache, type TtsCacheStore } from "../../src/modules/runtime/speech/tts-cache.js";

const frame: RuntimeAudioFrame = { data: new Uint8Array([1]), sampleRateHz: 24_000, channels: 1 };
const unusedClient = { send: async () => ({ outcome: "error" as const, reason: "not_configured" as const }) };

function snapshot(voicemailMessage = ""): AssistantVersionSnapshot {
  return {
    schemaVersion: 2, name: "Published", reusableTools: [], tools: [], files: [],
    transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
    model: { provider: "openai", model: "model", temperature: 0, systemPrompt: "prompt", firstMessage: "hello", firstMessageMode: "user-speaks-first" },
    voice: { provider: "openai", voiceId: "voice", name: "Voice" },
    analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
    advanced: {
      silenceTimeoutSeconds: 30, maxDurationSeconds: 300, backgroundSound: "off",
      recordingEnabled: false, privacyMode: false, voicemailMessage,
    },
  };
}

function mailbox(overrides: Partial<ResolvedVoicemailTool> = {}): ResolvedVoicemailTool {
  return {
    toolId: "tool_vm", versionId: "tv_vm", name: "leave_voicemail", description: "",
    mode: "custom", script: "Hi {{name}}, this is Acme about your renewal on {{renewal_date}}.",
    ...overrides,
  };
}

function bagWith(values: Record<string, unknown>): RuntimeVariableBag {
  const bag = new RuntimeVariableBag();
  bag.merge(values, { source: "CALL_INPUT", trust: "operator", operationId: "test" });
  return bag;
}

const call = (name: string, callId = "call_1"): RuntimeToolCall => ({ callId, name, arguments: "{}" });

describe("voicemail Tool admission", () => {
  it("runs only the modes this runtime can honestly perform", () => {
    expect(voicemailRefusal({ mode: "custom", script: "Hello {{name}}.", beepDetection: false })).toBeNull();
    expect(voicemailRefusal({ mode: "skip", script: "", beepDetection: false })).toBeNull();
  });

  it("leaves assistant mode to the snapshot, which is the only thing that knows its message", () => {
    // Resolution sees Tools, not Assistants, so it cannot judge this mode. It says so by
    // resolving it, and the admission check below is what refuses an unauthored message.
    expect(voicemailRefusal({ mode: "assistant", script: "", beepDetection: false })).toBeNull();
  });

  it("refuses an assistant-mode Tool when the Assistant has authored no message", () => {
    const mode = mailbox({ mode: "assistant", script: "" });
    expect(runtimeToolSetIssues(snapshot(""), [], [mode])).toContain("voicemail_assistant_message_empty");
    expect(runtimeToolSetIssues(snapshot("   "), [], [mode])).toContain("voicemail_assistant_message_empty");
    expect(runtimeToolSetIssues(snapshot("We missed you."), [], [mode])).toEqual([]);
    // A custom-script Tool is unaffected by the Assistant having no message.
    expect(runtimeToolSetIssues(snapshot(""), [], [mailbox()])).toEqual([]);
  });

  it("refuses a Voicemail Tool alongside automatic voicemail detection", () => {
    const detecting: AssistantVersionSnapshot = {
      ...snapshot("We missed you."),
      advanced: {
        ...snapshot("We missed you.").advanced,
        voicemailDetection: {
          detector: "runtime", type: "audio", beepMaxWaitSeconds: 30,
          backoff: { startAtSeconds: 5, frequencySeconds: 5, maxRetries: 6 },
        },
      },
    };
    expect(runtimeToolSetIssues(detecting, [], [mailbox()])).toContain("voicemail_strategy_conflict");
    // Detection alone, or the Tool alone, is a single strategy.
    expect(runtimeToolSetIssues(detecting, [], [])).toEqual([]);
    expect(runtimeToolSetIssues(snapshot("We missed you."), [], [mailbox()])).toEqual([]);
  });

  it("refuses beep detection rather than speaking over the greeting it was meant to wait out", () => {
    expect(voicemailRefusal({ mode: "custom", script: "Hi.", beepDetection: true }))
      .toBe("voicemail_beep_detection_unavailable");
    // Even skip: the customer asked for a behaviour this deployment cannot observe.
    expect(voicemailRefusal({ mode: "skip", script: "", beepDetection: true }))
      .toBe("voicemail_beep_detection_unavailable");
  });

  it("refuses a custom script that is empty or cannot parse", () => {
    expect(voicemailRefusal({ mode: "custom", script: "   ", beepDetection: false })).toBe("voicemail_script_empty");
    expect(voicemailRefusal({ mode: "custom", script: "Hi {% if %}", beepDetection: false })).toBe("voicemail_script_invalid");
  });

  it("refuses a mode it has never heard of instead of guessing", () => {
    expect(voicemailRefusal({ mode: "carrier", script: "Hi.", beepDetection: false })).toBe("voicemail_mode_unsupported");
  });

  it("holds a voicemail Tool to the same model-name uniqueness as every other Tool", () => {
    const http = { name: "leave_voicemail" } as ResolvedRuntimeTool;
    expect(runtimeToolSetIssues(snapshot(), [http], [mailbox()])).toContain("duplicate_model_tool_name");
    expect(runtimeToolSetIssues(snapshot(), [], [mailbox({ name: "leave voicemail" })])).toContain("invalid_reusable_tool_name");
  });
});

describe("voicemail Tool execution", () => {
  it("is advertised to the model with no arguments to invent", () => {
    const tools = buildRuntimeToolSet(snapshot(), { tools: [], voicemail: [mailbox()], client: unusedClient });
    expect(tools.definitions).toEqual([expect.objectContaining({
      name: "leave_voicemail",
      description: expect.stringContaining("voicemail"),
      parameters: expect.objectContaining({ type: "object" }),
    })]);
  });

  it("renders a campaign contact's variables through the call's own bag", async () => {
    const tools = buildRuntimeToolSet(snapshot(), {
      tools: [], voicemail: [mailbox()], client: unusedClient,
      variableBag: bagWith({ name: "Ada", renewal_date: "October 1st" }),
    });
    const outcome = await tools.execute(call("leave_voicemail"));
    expect(outcome).toMatchObject({
      endsCall: true,
      voicemail: { message: "Hi Ada, this is Acme about your renewal on October 1st." },
    });
    expect(outcome.isError).toBeUndefined();
  });

  it("does not leave a message with a hole in it", async () => {
    const tools = buildRuntimeToolSet(snapshot(), {
      tools: [], voicemail: [mailbox()], client: unusedClient,
      variableBag: bagWith({ name: "Ada" }), // renewal_date is missing
    });
    const outcome = await tools.execute(call("leave_voicemail"));
    // Reported to the model, and the call is NOT ended: it can still recover, typically by
    // calling endCall. What it must never do is speak "{{renewal_date}}" onto a mailbox.
    expect(outcome.isError).toBe(true);
    expect(outcome.endsCall).toBeUndefined();
    expect(outcome.voicemail).toBeUndefined();
    expect(outcome.output).not.toContain("renewal_date");
  });

  it("treats a script that renders to nothing as a failure, not a silent hang-up", async () => {
    const tools = buildRuntimeToolSet(snapshot(), {
      tools: [], voicemail: [mailbox({ script: "{% if false %}unused{% endif %}" })], client: unusedClient,
    });
    const outcome = await tools.execute(call("leave_voicemail"));
    expect(outcome).toMatchObject({ isError: true });
    expect(outcome.voicemail).toBeUndefined();
  });

  it("speaks the Assistant's own message in assistant mode, from the admitted snapshot", async () => {
    const tools = buildRuntimeToolSet(snapshot("Hi {{name}}, this is Acme. We will try again tomorrow."), {
      tools: [], voicemail: [mailbox({ mode: "assistant", script: "" })], client: unusedClient,
      variableBag: bagWith({ name: "Ada" }),
    });
    await expect(tools.execute(call("leave_voicemail"))).resolves.toMatchObject({
      endsCall: true,
      voicemail: { message: "Hi Ada, this is Acme. We will try again tomorrow." },
    });
  });

  it("skip ends the call and leaves nothing", async () => {
    const tools = buildRuntimeToolSet(snapshot(), { tools: [], voicemail: [mailbox({ mode: "skip", script: "" })], client: unusedClient });
    await expect(tools.execute(call("leave_voicemail"))).resolves.toMatchObject({ endsCall: true, voicemail: { message: null } });
  });
});

function harness(voicemailTools: ResolvedVoicemailTool[], variables: Record<string, unknown> = {}, ttsCache?: TtsCache) {
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  const realtime: RealtimeSession = {
    onParticipantAudio: () => undefined,
    onParticipantSpeechStart: () => undefined,
    onParticipantLeft: () => undefined,
    onError: () => undefined,
    publishAudio: vi.fn(async () => undefined), clearPublishedAudio: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
    awaitPlayout: vi.fn(async () => "played" as const),
  };
  const transcriber: TranscriberSession = {
    onTranscript: (handler) => { transcriptHandler = handler; },
    onSpeechStart: () => undefined,
    onError: () => undefined,
    send: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
  };
  const model = {
    generate: vi.fn(async (_input: RuntimeModelRequest, _signal: AbortSignal): Promise<RuntimeModelResponse> => ({ text: "answer", toolCalls: [] })),
  };
  const voice = { synthesize: vi.fn(async function* (_input: RuntimeVoiceRequest, _signal: AbortSignal) { yield frame; }) };
  const admission = {
    orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "version", snapshot: snapshot(),
    complianceMode: "off" as const,
  };
  const bag = bagWith(variables);
  const tools = buildRuntimeToolSet(admission.snapshot, { tools: [], voicemail: voicemailTools, client: unusedClient, variableBag: bag });
  const session = new RuntimeSession(admission, {
    realtime: { open: vi.fn(async () => realtime) },
    transcriber: { open: vi.fn(async () => transcriber) },
    model, voice,
    ...(ttsCache ? { ttsCache } : {}),
  }, tools);
  return { session, realtime, model, voice, transcript: (value: RuntimeTranscript) => transcriptHandler(value) };
}

const spoken = (h: ReturnType<typeof harness>) => h.voice.synthesize.mock.calls.map(([input]) => input.text);

describe("a session leaving a voicemail", () => {
  it("speaks the configured message -- not the model's words -- and ends as voicemail", async () => {
    const h = harness([mailbox()], { name: "Ada", renewal_date: "October 1st" });
    h.model.generate.mockResolvedValueOnce({ text: "Looks like a voicemail, I'll leave a note!", toolCalls: [call("leave_voicemail")] });
    await h.session.start();
    await h.transcript({ text: "Hi, you've reached Ada, leave a message after the tone", isFinal: true });

    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "voicemail" });
    expect(spoken(h)).toEqual(["Hi Ada, this is Acme about your renewal on October 1st."]);
    // What was left on the recording is part of the call's history; the chatter is not spoken.
    expect(h.session.history().at(-1)).toEqual({
      role: "assistant", content: "Hi Ada, this is Acme about your renewal on October 1st.",
    });
  });

  it("holds a turn that advertises voicemail instead of streaming model words that could reach a mailbox", async () => {
    // The realtime tool/speech invariant: voicemail is speech-exclusive, so while it is advertised
    // no model audio may play until the turn resolves. The turn is not streamed at all.
    const h = harness([mailbox()], { name: "Ada", renewal_date: "October 1st" });
    h.model.generate.mockResolvedValueOnce({ text: "Looks like a voicemail, I'll leave a note!", toolCalls: [call("leave_voicemail")] });
    const stream = vi.fn(async function* () {
      yield { type: "text" as const, text: "Looks like a voicemail, I'll leave a note! " };
    });
    Object.assign(h.model, { stream });
    await h.session.start();
    await h.transcript({ text: "Hi, you've reached Ada, leave a message after the tone", isFinal: true });

    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "voicemail" });
    expect(stream).not.toHaveBeenCalled();
    // Only the Tool-authorized message reached the recording.
    expect(spoken(h)).toEqual(["Hi Ada, this is Acme about your renewal on October 1st."]);
  });

  it("never serves a voicemail message from the TTS cache or writes one to it", async () => {
    const store: TtsCacheStore = { get: vi.fn(async () => null), set: vi.fn(async () => undefined) };
    const crypto = EncryptionService.withKeyring(parseKeyring({ masterKeyBase64: randomBytes(32).toString("base64") }));
    const cache = new TtsCache(store, crypto, { ttlSeconds: 600, maxEntryBytes: 1_048_576, readBudgetMs: 200 });

    // Not vacuous: the same session and cache DO use it for an ordinary reply.
    const ordinary = harness([mailbox()], { name: "Ada", renewal_date: "October 1st" }, cache);
    ordinary.model.generate.mockResolvedValueOnce({ text: "Thanks for calling Acme today.", toolCalls: [] });
    await ordinary.session.start();
    await ordinary.transcript({ text: "hello", isFinal: true });
    expect(store.get).toHaveBeenCalled();
    vi.mocked(store.get).mockClear();
    vi.mocked(store.set).mockClear();

    const h = harness([mailbox()], { name: "Ada", renewal_date: "October 1st" }, cache);
    h.model.generate.mockResolvedValueOnce({ text: "", toolCalls: [call("leave_voicemail")] });
    await h.session.start();
    await h.transcript({ text: "Hi, you've reached Ada, leave a message after the tone", isFinal: true });

    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "voicemail" });
    expect(spoken(h)).toEqual(["Hi Ada, this is Acme about your renewal on October 1st."]);
    expect(store.get).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it("skip hangs up without saying anything", async () => {
    const h = harness([mailbox({ mode: "skip", script: "" })]);
    h.model.generate.mockResolvedValueOnce({ text: "", toolCalls: [call("leave_voicemail")] });
    await h.session.start();
    await h.transcript({ text: "please leave a message", isFinal: true });

    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "voicemail" });
    expect(h.voice.synthesize).not.toHaveBeenCalled();
  });

  it("leaves ONE message when the model calls the Tool twice in a turn", async () => {
    const h = harness([mailbox()], { name: "Ada", renewal_date: "Oct 1" });
    h.model.generate.mockResolvedValueOnce({
      text: "", toolCalls: [call("leave_voicemail", "call_1"), call("leave_voicemail", "call_2")],
    });
    await h.session.start();
    await h.transcript({ text: "leave a message", isFinal: true });

    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "voicemail" });
    expect(spoken(h)).toHaveLength(1);
    const toolResults = h.session.history().filter((message) => message.role === "tool");
    expect(toolResults.map((message) => message.content)).toEqual([
      "Voicemail message left. The call is ending.",
      // Honest about the second one rather than claiming a message that was never spoken.
      "A voicemail was already handled in this turn; nothing further was left.",
    ]);
  });

  it("is not cut off by the greeting still playing, and still hangs up", async () => {
    let release!: () => void;
    const h = harness([mailbox({ script: "This is Acme, please call us back." })]);
    h.voice.synthesize.mockImplementation(async function* (_input: RuntimeVoiceRequest, signal: AbortSignal) {
      yield frame;
      await new Promise<void>((resolve) => { release = resolve; });
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      yield frame;
    });
    h.model.generate.mockResolvedValueOnce({ text: "", toolCalls: [call("leave_voicemail")] });
    await h.session.start();
    const turn = h.transcript({ text: "leave a message after the tone", isFinal: true });
    await vi.waitFor(() => expect(h.realtime.publishAudio).toHaveBeenCalledTimes(1));

    // The mailbox keeps talking -- a greeting tail, a transcribed beep. A human doing this would
    // be taking their turn; a machine doing it is noise, and yielding would clip the message.
    await h.transcript({ text: "beep", isFinal: false });
    expect(h.realtime.clearPublishedAudio).not.toHaveBeenCalled();

    release();
    await turn;
    await expect(h.session.waitForEnd()).resolves.toEqual({ reason: "voicemail" });
    expect(h.realtime.publishAudio).toHaveBeenCalledTimes(2);
    // The greeting never became a turn the model answered.
    expect(h.model.generate).toHaveBeenCalledTimes(1);
  });

  it("keeps the call up and tells the model when the message cannot be rendered in full", async () => {
    const h = harness([mailbox()], { name: "Ada" }); // no renewal_date
    h.model.generate
      .mockResolvedValueOnce({ text: "", toolCalls: [call("leave_voicemail")] })
      .mockResolvedValueOnce({ text: "Sorry, I'll call back later.", toolCalls: [] });
    await h.session.start();
    await h.transcript({ text: "leave a message", isFinal: true });

    expect(h.realtime.close).not.toHaveBeenCalled();
    expect(spoken(h).join(" ")).not.toContain("{{");
    const toolResult = h.session.history().find((message) => message.role === "tool");
    expect(toolResult).toMatchObject({ isError: true });
  });
});
