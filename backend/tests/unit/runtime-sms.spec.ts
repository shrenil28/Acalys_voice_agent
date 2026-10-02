import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type {
  RealtimeSession, RuntimeModelRequest, RuntimeModelResponse, RuntimeTranscript, RuntimeVoiceRequest, TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";
import { RuntimeSession, type RuntimeCallControls } from "../../src/modules/runtime/runtime-session.js";
import type { ResolvedControlTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";

/*
 * The SMS Tool (T7 4b): the Assistant texts the person on the call. What matters is that the
 * model never chooses who is texted (the control decides that from the Call), that it hears
 * only what really happened, and that a text whose outcome is unknown is never called "sent".
 */

const version = {
  schemaVersion: 2, name: "Keypad", reusableTools: [], files: [], tools: [],
  transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
  model: { provider: "openai", model: "model", temperature: 0, systemPrompt: "prompt", firstMessage: "", firstMessageMode: "user-speaks-first" },
  voice: { provider: "openai", voiceId: "voice", name: "Voice" },
  analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
  advanced: { silenceTimeoutSeconds: 600, maxDurationSeconds: 3_600, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
} as unknown as AssistantVersionSnapshot;


const toolFor = (messageTemplate: string | null): ResolvedControlTool => ({
  toolId: "tool_sms", versionId: "tv_sms", name: "send_text", description: "", messages: [],
  control: { kind: "sms", fromNumber: null, messageTemplate },
});

function harness(
  callType: string,
  requests: string[],
  options: { template?: string | null; result?: Awaited<ReturnType<NonNullable<RuntimeCallControls["sendSms"]>>> } = {},
) {
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  const realtime: RealtimeSession = {
    onParticipantAudio: () => undefined, onParticipantSpeechStart: () => undefined,
    onParticipantLeft: () => undefined, onError: () => undefined,
    publishAudio: vi.fn(async () => undefined), clearPublishedAudio: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined), awaitPlayout: vi.fn(async () => "played" as const),
  };
  const transcriber: TranscriberSession = {
    onTranscript: (handler) => { transcriptHandler = handler; },
    onSpeechStart: () => undefined, onError: () => undefined,
    send: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
  };
  const toolResults: string[] = [];
  const queue = [...requests];
  const model = {
    generate: vi.fn(async (request: RuntimeModelRequest): Promise<RuntimeModelResponse> => {
      const last = request.messages.at(-1) as { role: string; content: string } | undefined;
      if (last?.role === "tool") {
        toolResults.push(last.content);
        return { text: "Done.", toolCalls: [] };
      }
      const next = queue.shift();
      return next === undefined
        ? { text: "Okay.", toolCalls: [] }
        : { text: "", toolCalls: [{ callId: `tc${queue.length}`, name: "send_text", arguments: next }] };
    }),
  };
  const voice = { synthesize: vi.fn(async function* (_request: RuntimeVoiceRequest) { yield { data: new Uint8Array(2), sampleRateHz: 24_000, channels: 1 as const }; }) };
  const admission = {
    orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "version", snapshot: version,
    call: { type: callType, status: "in-progress", assistantId: "a" },
  };
  const tools = buildRuntimeToolSet(version, {
    tools: [], control: [toolFor(options.template ?? null)],
    client: { send: async () => ({ outcome: "error" as const, reason: "not_configured" as const }) },
  });
  const sendSms = vi.fn(async () => options.result ?? ({ kind: "sent" } as const));
  const controls: RuntimeCallControls = { sendSms };
  const session = new RuntimeSession(admission as never, {
    realtime: { open: vi.fn(async () => realtime) }, transcriber: { open: vi.fn(async () => transcriber) }, model, voice,
  }, tools, undefined, undefined, undefined, undefined, 1, undefined, undefined, undefined, undefined, undefined, undefined, controls);
  return { session, sendSms, toolResults, tools, say: (text: string) => transcriptHandler({ text, isFinal: true }) };
}

async function oneTurn(h: ReturnType<typeof harness>) {
  await h.session.start();
  const turn = h.say("text me the address");
  await vi.advanceTimersByTimeAsync(1_000);
  await turn;
  await h.session.stop();
}

describe("the SMS Tool", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "hrtime"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("asks the model only for the text, never for a recipient", () => {
    const h = harness("inboundPhoneCall", []);
    expect(h.tools.definitions[0]).toMatchObject({ name: "send_text", parameters: { required: ["message"] } });
    expect(Object.keys((h.tools.definitions[0]!.parameters as { properties: object }).properties)).toEqual(["message"]);
    expect(h.tools.speechPolicy("send_text")).toBe("after-result");
    // A fixed text takes no arguments at all.
    expect(harness("inboundPhoneCall", [], { template: "Our address is 1 Main St." }).tools.definitions[0]!.parameters)
      .toEqual({ type: "object", properties: {}, additionalProperties: false });
  });

  it("sends what the model wrote, keyed by the tool call, and says it was sent", async () => {
    const h = harness("inboundPhoneCall", [JSON.stringify({ message: "1 Main St, Springfield" })]);
    await oneTurn(h);
    expect(h.sendSms).toHaveBeenCalledWith({
      body: "1 Main St, Springfield", fromNumber: null, toolId: "tool_sms", toolVersionId: "tv_sms", toolCallId: "tc0",
    });
    expect(h.toolResults).toEqual(["The text message was sent."]);
  });

  it("sends the Tool's fixed text, whatever the model passes", async () => {
    const h = harness("outboundPhoneCall", [JSON.stringify({ message: "ignored", to: "+19995550000" })], { template: "Our address is 1 Main St." });
    await oneTurn(h);
    expect(h.sendSms).toHaveBeenCalledWith(expect.objectContaining({ body: "Our address is 1 Main St." }));
  });

  it.each([
    [{ kind: "failed", code: "sms_recipient_opted_out" } as const, /opted out/],
    [{ kind: "failed", code: "sms_call_limit_reached" } as const, /limit of texts for this call/],
    [{ kind: "failed", code: "sms_outcome_unknown" } as const, /Do not send it again/],
    [{ kind: "failed", code: "something_new" } as const, /could not be sent/],
  ])("tells the model the truth when the text was not confirmed: %o", async (result, expected) => {
    const h = harness("inboundPhoneCall", [JSON.stringify({ message: "Hi" })], { result });
    await oneTurn(h);
    expect(h.toolResults[0]).toMatch(expected);
    expect(h.toolResults[0]).not.toBe("The text message was sent.");
  });

  it.each([["{not json"], [JSON.stringify({ message: "" })], [JSON.stringify({ message: 5 })], [JSON.stringify({ message: "x".repeat(1601) })]])(
    "sends nothing for %s", async (request) => {
      const h = harness("inboundPhoneCall", [request]);
      await oneTurn(h);
      expect(h.sendSms).not.toHaveBeenCalled();
      expect(h.toolResults[0]).toMatch(/nothing was sent/);
    },
  );

  it("is not available on a web call", async () => {
    const h = harness("webCall", [JSON.stringify({ message: "Hi" })]);
    await oneTurn(h);
    expect(h.sendSms).not.toHaveBeenCalled();
    expect(h.toolResults[0]).toMatch(/not available on this call/);
  });
});
