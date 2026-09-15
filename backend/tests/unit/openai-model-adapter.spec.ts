import { llm } from "@livekit/agents";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderChatChunk } from "../../src/modules/runtime/model-stream.js";
import type { RuntimeModelEvent, RuntimeModelRequest } from "../../src/modules/runtime/runtime-adapters.js";

/*
 * The OpenAI model adapter against the LiveKit agents library it is built on. Only the provider plugin's
 * `LLM` is replaced -- it would otherwise reach the network. The chat context, function-call items and
 * tool definitions are the real library's, so a library upgrade that changes their shape fails here
 * rather than on a live call.
 */

const fake = vi.hoisted(() => {
  const state = {
    options: [] as Record<string, unknown>[],
    chats: [] as { chatCtx: unknown; toolCtx?: unknown[]; closed: number }[],
    modelsClosed: 0,
    chunks: [] as ProviderChatChunk[],
    /** When set, the chat stream waits here after yielding its chunks, so an abort can land mid-stream. */
    hold: null as Promise<void> | null,
  };
  class FakeLLM {
    constructor(options: Record<string, unknown>) {
      state.options.push(options);
    }
    chat(input: { chatCtx: unknown; toolCtx?: unknown[] }) {
      const record = { ...input, closed: 0 };
      state.chats.push(record);
      const chunks = [...state.chunks];
      const hold = state.hold;
      return {
        close: () => { record.closed += 1; },
        async *[Symbol.asyncIterator]() {
          for (const chunk of chunks) yield chunk;
          if (hold) await hold;
        },
      };
    }
    async aclose() {
      state.modelsClosed += 1;
    }
  }
  return { state, FakeLLM };
});

vi.mock("@livekit/agents-plugin-openai", () => ({ LLM: fake.FakeLLM }));

const { OpenAIModelAdapter } = await import("../../src/modules/runtime/adapters/openai-model-adapter.js");

const request = (overrides: Partial<RuntimeModelRequest> = {}): RuntimeModelRequest => ({
  model: "gpt-4o",
  systemPrompt: "You are helpful.",
  temperature: 0.2,
  messages: [{ role: "user", content: "Where is my order?" }],
  ...overrides,
});

async function drain(events: AsyncIterable<RuntimeModelEvent>): Promise<RuntimeModelEvent[]> {
  const out: RuntimeModelEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

beforeEach(() => {
  fake.state.options.length = 0;
  fake.state.chats.length = 0;
  fake.state.modelsClosed = 0;
  fake.state.chunks = [];
  fake.state.hold = null;
});

describe("building the provider request", () => {
  it("passes the key, model and temperature, and a token limit only when one is set", async () => {
    await drain(new OpenAIModelAdapter("sk-test").stream(request(), new AbortController().signal));
    await drain(new OpenAIModelAdapter("sk-test").stream(request({ maxTokens: 300 }), new AbortController().signal));

    expect(fake.state.options[0]).toEqual({ apiKey: "sk-test", model: "gpt-4o", temperature: 0.2 });
    // Absent, not present as undefined: an explicit undefined can still reach the provider request.
    expect(fake.state.options[0]).not.toHaveProperty("maxCompletionTokens");
    expect(fake.state.options[1]).toEqual({ apiKey: "sk-test", model: "gpt-4o", temperature: 0.2, maxCompletionTokens: 300 });
  });

  it("rebuilds the history as the library's chat context: system, turns, calls and their results", async () => {
    await drain(new OpenAIModelAdapter("sk-test").stream(request({
      messages: [
        { role: "user", content: "Cancel order 7" },
        // A turn that only called a Tool carries no words, and must not leave a blank message behind.
        { role: "assistant", content: "  ", toolCalls: [{ callId: "call_1", name: "cancel_order", arguments: "{\"id\":7}" }] },
        { role: "tool", toolCallId: "call_1", content: "HTTP 200", isError: false },
        { role: "tool", toolCallId: "call_2", content: "failed", isError: true },
        { role: "assistant", content: "It is cancelled." },
      ],
    }), new AbortController().signal));

    const context = fake.state.chats[0]!.chatCtx as llm.ChatContext;
    expect(context).toBeInstanceOf(llm.ChatContext);
    const items = context.items.map((item) => {
      if (item.type === "message") return { type: item.type, role: item.role, text: item.textContent };
      if (item.type === "function_call") return { type: item.type, callId: item.callId, name: item.name, args: item.args };
      if (item.type === "function_call_output") return { type: item.type, callId: item.callId, output: item.output, isError: item.isError };
      return { type: item.type };
    });
    expect(items).toEqual([
      { type: "message", role: "system", text: "You are helpful." },
      { type: "message", role: "user", text: "Cancel order 7" },
      { type: "function_call", callId: "call_1", name: "cancel_order", args: "{\"id\":7}" },
      { type: "function_call_output", callId: "call_1", output: "HTTP 200", isError: false },
      { type: "function_call_output", callId: "call_2", output: "failed", isError: true },
      { type: "message", role: "assistant", text: "It is cancelled." },
    ]);
  });

  it("omits the system message when there is no prompt", async () => {
    await drain(new OpenAIModelAdapter("sk-test").stream(request({ systemPrompt: "" }), new AbortController().signal));
    const context = fake.state.chats[0]!.chatCtx as llm.ChatContext;
    expect(context.items.map((item) => (item.type === "message" ? item.role : item.type))).toEqual(["user"]);
  });

  it("advertises Tools to the model but refuses to execute one inside the adapter", async () => {
    const parameters = { type: "object", properties: { id: { type: "integer" } }, required: ["id"] };
    await drain(new OpenAIModelAdapter("sk-test").stream(request({
      tools: [{ name: "cancel_order", description: "Cancel an order.", parameters }],
    }), new AbortController().signal));
    await drain(new OpenAIModelAdapter("sk-test").stream(request(), new AbortController().signal));

    const advertised = fake.state.chats[0]!.toolCtx as { execute: (args: unknown) => Promise<unknown> }[];
    expect(advertised).toHaveLength(1);
    await expect(advertised[0]!.execute({ id: 7 })).rejects.toThrow(/executed by the session/);
    // No Tools means no tool context at all, rather than an empty one.
    expect(fake.state.chats[1]).not.toHaveProperty("toolCtx");
  });
});

describe("streaming the reply", () => {
  it("turns provider chunks into text, tool-call and usage events, and closes the stream when done", async () => {
    fake.state.chunks = [
      { delta: { content: "Let me " } },
      { delta: { content: "" } },
      { delta: { content: "check.", toolCalls: [{ callId: "call_9", name: "lookup", args: "{}" }] } },
      { usage: { promptTokens: 120, completionTokens: 8, promptCachedTokens: 100 } },
    ];
    const events = await drain(new OpenAIModelAdapter("sk-test").stream(request(), new AbortController().signal));

    expect(events).toEqual([
      { type: "text", text: "Let me " },
      { type: "text", text: "check." },
      { type: "tool_call", call: { callId: "call_9", name: "lookup", arguments: "{}" } },
      { type: "usage", usage: { inputTokens: 120, outputTokens: 8, cachedInputTokens: 100 } },
    ]);
    expect(fake.state.chats[0]!.closed).toBeGreaterThanOrEqual(1);
    expect(fake.state.modelsClosed).toBe(1);
  });

  it("collects the whole reply for generate", async () => {
    fake.state.chunks = [
      { delta: { content: "Order 7 " } },
      { delta: { content: "is cancelled.", toolCalls: [{ callId: "call_1", name: "notify", args: "{\"sms\":true}" }] } },
    ];
    const response = await new OpenAIModelAdapter("sk-test").generate(request(), new AbortController().signal);
    expect(response).toEqual({ text: "Order 7 is cancelled.", toolCalls: [{ callId: "call_1", name: "notify", arguments: "{\"sms\":true}" }] });
  });
});

describe("aborting", () => {
  it("refuses before anything is requested when the signal already fired", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(drain(new OpenAIModelAdapter("sk-test").stream(request(), controller.signal))).rejects.toMatchObject({ name: "AbortError" });
    expect(fake.state.options).toHaveLength(0);
  });

  it("closes the provider stream and the model when a barge-in aborts mid-reply", async () => {
    let release!: () => void;
    fake.state.hold = new Promise<void>((resolve) => { release = resolve; });
    fake.state.chunks = [{ delta: { content: "I was saying" } }];
    const controller = new AbortController();
    const iterator = new OpenAIModelAdapter("sk-test").stream(request(), controller.signal)[Symbol.asyncIterator]();

    expect(await iterator.next()).toEqual({ done: false, value: { type: "text", text: "I was saying" } });
    const pending = iterator.next();
    controller.abort();
    // The abort listener closes the provider stream at once; the stream then ends and the adapter refuses.
    expect(fake.state.chats[0]!.closed).toBeGreaterThanOrEqual(1);
    release();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fake.state.modelsClosed).toBe(1);
  });
});
