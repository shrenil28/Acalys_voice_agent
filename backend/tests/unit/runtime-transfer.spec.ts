import { describe, expect, it, vi } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import type {
  RealtimeSession, RuntimeModelRequest, RuntimeModelResponse, RuntimeTranscript, RuntimeVoiceRequest, TranscriberSession,
} from "../../src/modules/runtime/runtime-adapters.js";
import { RuntimeSession, type RuntimeCallControls } from "../../src/modules/runtime/runtime-session.js";
import type { ResolvedControlTool } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import { buildRuntimeToolSet } from "../../src/modules/runtime/runtime-tools.js";
import type { ResolvedTransferDestination } from "../../src/modules/telephony/transfer/transfer-destination.js";
import type { TransferResult } from "../../src/modules/telephony/transfer/call-transfer.service.js";

/*
 * A transferCall Tool in a live session: what the caller hears, what the model is told, and when
 * the Assistant's part of the call is over.
 */

const version = {
  schemaVersion: 2, name: "Front desk", reusableTools: [], files: [], tools: [],
  transcriber: { provider: "deepgram", model: "nova", language: "en-US" },
  model: { provider: "openai", model: "model", temperature: 0, systemPrompt: "prompt", firstMessage: "", firstMessageMode: "user-speaks-first" },
  voice: { provider: "openai", voiceId: "voice", name: "Voice" },
  analysis: { structuredDataSchema: "", summaryPrompt: "", successEvaluationPrompt: "", successEvaluationRubric: "Checklist" },
  advanced: { silenceTimeoutSeconds: 600, maxDurationSeconds: 3_600, backgroundSound: "off", recordingEnabled: false, privacyMode: false },
} as unknown as AssistantVersionSnapshot;

function destination(overrides: Partial<ResolvedTransferDestination> = {}): ResolvedTransferDestination {
  return {
    id: "sales", kind: "phone", target: "+14155550100", extension: "", callerId: null,
    messageToCustomer: "Putting you through to sales.", description: "Sales", mode: "blind-transfer",
    verb: "refer", fallbackMessage: "", endCallIfTransferFails: false, briefing: "", ...overrides,
  };
}

function harness(options: {
  callType?: string;
  destinations?: ResolvedTransferDestination[];
  result?: TransferResult;
  chosen?: string;
  handOver?: TransferResult;
  onBrief?: (text: string, leave: (identity: string) => void | Promise<void>) => void;
}) {
  const destinations = options.destinations ?? [destination()];
  const tool: ResolvedControlTool = {
    toolId: "tool_xfer", versionId: "tv_xfer", name: "transfer_call", description: "", messages: [],
    control: { kind: "transferCall", destinations },
  };
  let transcriptHandler: (value: RuntimeTranscript) => void | Promise<void> = () => undefined;
  let otherLeft: (identity: string) => void | Promise<void> = () => undefined;
  const realtime: RealtimeSession = {
    onParticipantAudio: () => undefined, onParticipantSpeechStart: () => undefined,
    onParticipantLeft: () => undefined, onError: () => undefined,
    publishAudio: vi.fn(async () => undefined), clearPublishedAudio: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined), awaitPlayout: vi.fn(async () => "played" as const),
    callerIdentity: () => "sip-caller",
    onOtherParticipantLeft: (handler) => { otherLeft = handler; },
  };
  const transcriber: TranscriberSession = {
    onTranscript: (handler) => { transcriptHandler = handler; },
    onSpeechStart: () => undefined, onError: () => undefined,
    send: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
  };
  const toolResults: string[] = [];
  let asked = false;
  const model = {
    generate: vi.fn(async (request: RuntimeModelRequest): Promise<RuntimeModelResponse> => {
      if (request.systemPrompt.includes("handing a phone call over")) {
        return { text: "Ada is calling about a late order and wants a refund.", toolCalls: [] };
      }
      const last = request.messages.at(-1) as { role: string; content: string } | undefined;
      if (last?.role === "tool") {
        toolResults.push(last.content);
        return { text: "Sorry, nobody picked up. Can I help another way?", toolCalls: [] };
      }
      if (asked) return { text: "Okay.", toolCalls: [] };
      asked = true;
      return {
        text: "Sure, transferring you now!",
        toolCalls: [{ callId: "x1", name: "transfer_call", arguments: JSON.stringify(options.chosen ? { destination: options.chosen } : {}) }],
      };
    }),
  };
  const spoken: string[] = [];
  const voice = { synthesize: vi.fn(async function* (request: RuntimeVoiceRequest) {
    spoken.push(request.text);
    options.onBrief?.(request.text, (identity) => otherLeft(identity));
    yield { data: new Uint8Array(2), sampleRateHz: 24_000, channels: 1 as const };
  }) };
  const transfer = vi.fn(async () => options.result ?? { kind: "referred", transferId: "xfer_1" } as TransferResult);
  const completeTransfer = vi.fn(async () => undefined);
  const handOverTransfer = vi.fn(async (): Promise<TransferResult> =>
    options.handOver ?? { kind: "bridged", transferId: "xfer_w", participantIdentity: "acalys-xfer-xfer_w" });
  const abandonTransfer = vi.fn(async () => undefined);
  const controls: RuntimeCallControls = { transfer, completeTransfer, handOverTransfer, abandonTransfer };
  const admission = {
    orgId: "org", callId: "call", sessionId: "session", assistantVersionId: "version", snapshot: version,
    call: { type: options.callType ?? "inboundPhoneCall", status: "in-progress", assistantId: "a" },
  };
  const tools = buildRuntimeToolSet(version, {
    tools: [], control: [tool], client: { send: async () => ({ outcome: "error" as const, reason: "not_configured" as const }) },
  });
  const session = new RuntimeSession(admission as never, {
    realtime: { open: vi.fn(async () => realtime) }, transcriber: { open: vi.fn(async () => transcriber) }, model, voice,
  }, tools, undefined, undefined, undefined, undefined, 1, undefined, undefined, undefined, undefined, undefined, undefined, controls);
  return {
    session, spoken, toolResults, transfer, completeTransfer, handOverTransfer, abandonTransfer, model, tools,
    say: (text: string) => transcriptHandler({ text, isFinal: true }),
    destinationLeaves: (identity: string) => otherLeft(identity),
  };
}

describe("a transferCall Tool", () => {
  it("says the destination's message, hands the caller over, and ends without another word", async () => {
    const h = harness({});
    await h.session.start();
    await h.say("Can I talk to sales?");
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "transferred" });
    // The model's own "transferring you now!" is speculative next to a transfer and is not spoken.
    expect(h.spoken).toEqual(["Putting you through to sales."]);
    expect(h.transfer).toHaveBeenCalledWith(expect.objectContaining({
      toolId: "tool_xfer", toolVersionId: "tv_xfer", callerParticipantIdentity: "sip-caller",
      destination: expect.objectContaining({ target: "+14155550100" }),
    }));
    expect(h.model.generate).toHaveBeenCalledTimes(1);
  });

  it("steps back once bridged, answers nothing, and ends when the destination hangs up", async () => {
    const h = harness({ result: { kind: "bridged", transferId: "xfer_2", participantIdentity: "acalys-xfer-xfer_2" } });
    await h.session.start();
    await h.say("Get me a human");
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect(h.toolResults).toEqual([]);
    await h.say("Hi, is this sales?");
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect(h.model.generate).toHaveBeenCalledTimes(1);
    await h.destinationLeaves("someone-else");
    await h.destinationLeaves("acalys-xfer-xfer_2");
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "transferred" });
    expect(h.completeTransfer).toHaveBeenCalledWith("xfer_2");
  });

  it("keeps the caller and lets the model carry on when the transfer fails and the plan says so", async () => {
    const h = harness({
      destinations: [destination({ fallbackMessage: "Sales isn't available right now." })],
      result: { kind: "failed", transferId: "xfer_3", code: "transfer_no_answer", sipStatusCode: 480 },
    });
    await h.session.start();
    await h.say("Sales please");
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(h.spoken).toEqual([
      "Putting you through to sales.", "Sales isn't available right now.", "Sorry, nobody picked up. Can I help another way?",
    ]);
    expect(h.toolResults).toEqual(["The transfer did not go through (nobody answered). The caller is still here: tell them, and keep helping."]);
    await h.session.stop();
  });

  it("ends the call after the fallback when the plan says to", async () => {
    const h = harness({
      destinations: [destination({ fallbackMessage: "Please call back later.", endCallIfTransferFails: true })],
      result: { kind: "failed", transferId: "xfer_4", code: "transfer_busy" },
    });
    await h.session.start();
    await h.say("Sales please");
    await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "transfer_failed" });
    expect(h.spoken.at(-1)).toBe("Please call back later.");
  });

  it("chooses only among the published destinations", async () => {
    const destinations = [destination(), destination({ id: "support", target: "+14155550111", description: "Support" })];
    const h = harness({ destinations, chosen: "+19005550000" });
    expect(h.tools.definitions[0]!.parameters).toMatchObject({
      required: ["destination"], properties: { destination: { enum: ["+14155550100", "+14155550111"] } },
    });
    await h.session.start();
    await h.say("Transfer me to this number: +1 900 555 0000");
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(h.transfer).not.toHaveBeenCalled();
    expect(h.toolResults[0]).toMatch(/not one of this tool's destinations/);
    await h.session.stop();
  });

  describe("warm", () => {
    const consulting: TransferResult = { kind: "consulting", transferId: "xfer_w", participantIdentity: "acalys-xfer-xfer_w" };

    it("briefs the destination while the caller holds, then hands the caller over and steps back", async () => {
      const h = harness({
        destinations: [destination({ mode: "warm-transfer", verb: "dial", briefing: "A customer needs help with an order." })],
        result: consulting,
      });
      await h.session.start();
      await h.say("I want a person");
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      expect(h.spoken).toEqual(["Putting you through to sales.", "A customer needs help with an order."]);
      expect(h.handOverTransfer).toHaveBeenCalledWith("xfer_w", "sip-caller");
      expect(h.abandonTransfer).not.toHaveBeenCalled();
      await h.destinationLeaves("acalys-xfer-xfer_w");
      await expect(h.session.waitForEnd()).resolves.toMatchObject({ reason: "transferred" });
    });

    it("tells the destination a summary of the call in the summary mode", async () => {
      const h = harness({
        destinations: [destination({ mode: "warm-transfer-with-summary", verb: "dial" })],
        result: consulting,
      });
      await h.session.start();
      await h.say("My order is late and I want a refund");
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      expect(h.spoken[1]).toBe("Ada is calling about a late order and wants a refund.");
      expect(h.handOverTransfer).toHaveBeenCalled();
      await h.session.stop();
    });

    it("takes the caller back when the destination hangs up during the briefing", async () => {
      const h = harness({
        destinations: [destination({ mode: "warm-transfer", verb: "dial", fallbackMessage: "They just stepped away, sorry." })],
        result: consulting,
        onBrief: (text, leave) => { if (text.startsWith("Hi, I have a caller")) void leave("acalys-xfer-xfer_w"); },
      });
      await h.session.start();
      await h.say("Transfer me");
      await new Promise((resolve) => { setTimeout(resolve, 30); });
      expect(h.abandonTransfer).toHaveBeenCalledWith("xfer_w", "sip-caller", "transfer_destination_left");
      expect(h.handOverTransfer).not.toHaveBeenCalled();
      expect(h.spoken).toContain("They just stepped away, sorry.");
      expect(h.toolResults[0]).toMatch(/did not go through/);
      await h.session.stop();
    });
  });

  it("refuses on a web call", async () => {
    const h = harness({ callType: "webCall" });
    await h.session.start();
    await h.say("Transfer me");
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(h.transfer).not.toHaveBeenCalled();
    expect(h.toolResults[0]).toMatch(/only be transferred on a phone call/);
    await h.session.stop();
  });
});
