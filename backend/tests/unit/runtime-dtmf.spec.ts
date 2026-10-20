import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type {
  RealtimeSession, RuntimeModelRequest, RuntimeModelResponse, RuntimeTranscript, RuntimeVoiceRequest, TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";
import { RuntimeSession } from "../../src/modules/runtime/runtime-session.js";
import type { ResolvedControlTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";

/*
 * The DTMF Tool: the model presses keys, usually to get through a phone menu. What matters is
 * that the menu hears exactly the keys asked for, paced so it registers them, that a runaway
 * model cannot flood it, and that no key ever reaches a log.
 */

const version = {
  schemaVersion: 2, name: "Keypad", reusableTools: [], files: [], tools: [],
  transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
  model: { provider: "openai", model: "model", temperature: 0, systemPrompt: "prompt", firstMessage: "", firstMessageMode: "user-speaks-first" },
  voice: { provider: "openai", voiceId: "voice", name: "Voice" },
  analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
  advanced: { silenceTimeoutSeconds: 600, maxDurationSeconds: 3_600, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
} as unknown as AssistantVersionSnapshot;

const keypad: ResolvedControlTool = {
  toolId: "tool_dtmf", versionId: "tv_dtmf", name: "press_keys", description: "", messages: [], control: { kind: "dtmf" },
};

function harness(callType: string, requests: string[], dtmf?: (digit: string) => Promise<void>) {
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  const pressed: Array<{ digit: string; at: number }> = [];
  const realtime: RealtimeSession = {
    onParticipantAudio: () => undefined, onParticipantSpeechStart: () => undefined,
    onParticipantLeft: () => undefined, onError: () => undefined,
    publishAudio: vi.fn(async () => undefined), clearPublishedAudio: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined), awaitPlayout: vi.fn(async () => "played" as const),
    publishDtmf: vi.fn(dtmf ?? (async (digit: string) => { pressed.push({ digit, at: Date.now() }); })),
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
        : { text: "", toolCalls: [{ callId: `c${queue.length}`, name: "press_keys", arguments: next }] };
    }),
  };
  const voice = { synthesize: vi.fn(async function* (_request: RuntimeVoiceRequest) { yield { data: new Uint8Array(2), sampleRateHz: 24_000, channels: 1 as const }; }) };
  const logged: Array<{ type: string; payload?: Record<string, unknown>; errorCode?: string }> = [];
  const artifactLog = { append: vi.fn(async (event: { type: string; payload?: Record<string, unknown>; errorCode?: string }) => { logged.push(event); }) };
  const admission = {
    orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "version", snapshot: version,
    call: { type: callType, status: "in-progress", assistantId: "a" },
  };
  const tools = buildRuntimeToolSet(version, {
    tools: [], control: [keypad], client: { send: async () => ({ outcome: "error" as const, reason: "not_configured" as const }) },
  });
  const session = new RuntimeSession(admission as never, {
    realtime: { open: vi.fn(async () => realtime) }, transcriber: { open: vi.fn(async () => transcriber) }, model, voice,
  }, tools, undefined, undefined, undefined, artifactLog as never);
  return { session, pressed, toolResults, logged, tools, say: (text: string) => transcriptHandler({ text, isFinal: true }) };
}

describe("the DTMF Tool", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "hrtime"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("presses exactly the keys asked for, paced, with w as a half-second pause", async () => {
    const h = harness("outboundPhoneCall", [JSON.stringify({ digits: "1w#" })]);
    await h.session.start();
    const turn = h.say("Press 1 for sales");
    await vi.advanceTimersByTimeAsync(2_000);
    await turn;
    expect(h.pressed.map((key) => key.digit)).toEqual(["1", "#"]);
    // 250 ms after the first key, then the 500 ms pause.
    expect(h.pressed[1]!.at - h.pressed[0]!.at).toBeGreaterThanOrEqual(750);
    expect(h.toolResults).toEqual(["Pressed 2 keys."]);
    await h.session.stop();
  });

  it("advertises one validated argument", () => {
    const h = harness("outboundPhoneCall", []);
    expect(h.tools.definitions[0]).toMatchObject({
      name: "press_keys",
      parameters: { required: ["digits"], properties: { digits: { pattern: "^[0-9*#A-Dw]{1,32}$" } } },
    });
    expect(h.tools.speechPolicy("press_keys")).toBe("after-result");
  });

  it.each([
    [JSON.stringify({ digits: "12a" })], [JSON.stringify({ digits: "" })], [JSON.stringify({ digits: "1".repeat(33) })],
    [JSON.stringify({ digits: "ww" })], ["{not json"], [JSON.stringify({ keys: "1" })],
  ])("presses nothing for %s", async (request) => {
    const h = harness("outboundPhoneCall", [request]);
    await h.session.start();
    const turn = h.say("go");
    await vi.advanceTimersByTimeAsync(1_000);
    await turn;
    expect(h.pressed).toEqual([]);
    expect(h.toolResults[0]).toMatch(/nothing was pressed/);
    await h.session.stop();
  });

  it("refuses on a web call, which has no keypad", async () => {
    const h = harness("webCall", [JSON.stringify({ digits: "1" })]);
    await h.session.start();
    const turn = h.say("press one");
    await vi.advanceTimersByTimeAsync(1_000);
    await turn;
    expect(h.pressed).toEqual([]);
    expect(h.toolResults).toEqual(["Keypad tones can only be sent on a phone call; nothing was pressed."]);
    expect(h.logged).toContainEqual(expect.objectContaining({ type: "dtmf.failed", errorCode: "dtmf_not_phone_call" }));
    await h.session.stop();
  });

  it("stops a runaway model: at most 10 keypad requests a minute", async () => {
    const requests = Array.from({ length: 11 }, () => JSON.stringify({ digits: "5" }));
    const h = harness("outboundPhoneCall", requests);
    await h.session.start();
    for (let turn = 0; turn < 11; turn += 1) {
      const said = h.say(`prompt ${turn}`);
      await vi.advanceTimersByTimeAsync(400);
      await said;
    }
    expect(h.pressed).toHaveLength(10);
    expect(h.toolResults.at(-1)).toMatch(/Too many keypad requests/);
    await h.session.stop();
  });

  it("reports honestly when sending fails part-way", async () => {
    let calls = 0;
    const h = harness("outboundPhoneCall", [JSON.stringify({ digits: "123" })], async () => {
      calls += 1;
      if (calls === 2) throw new Error("room gone");
    });
    await h.session.start();
    const turn = h.say("go");
    await vi.advanceTimersByTimeAsync(2_000);
    await turn;
    expect(h.toolResults).toEqual(["The keypad tones failed after 1 of 3 keys; the rest were not pressed."]);
    await h.session.stop();
  });

  it("logs how many keys, never which", async () => {
    const h = harness("inboundPhoneCall", [JSON.stringify({ digits: "4111w1111" })]);
    await h.session.start();
    const turn = h.say("enter your card");
    await vi.advanceTimersByTimeAsync(5_000);
    await turn;
    const sent = h.logged.find((event) => event.type === "dtmf.sent");
    expect(sent?.payload).toEqual({ digitCount: 8 });
    expect(JSON.stringify(h.logged)).not.toContain("4111");
    await h.session.stop();
  });
});
