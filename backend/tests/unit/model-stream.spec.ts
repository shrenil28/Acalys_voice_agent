import { describe, expect, it } from "vitest";
import { collectModelStream, modelEventsFromChunks, type ProviderChatChunk } from "../../src/modules/runtime/model-stream.js";
import type { RuntimeModelEvent } from "../../src/modules/runtime/runtime-adapters.js";

async function* from<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

describe("model stream mapping", () => {
  it("turns provider chunks into text deltas, tool calls and usage, in order", async () => {
    const chunks: ProviderChatChunk[] = [
      { delta: { content: "Hel" } },
      { delta: { content: "" } },
      { delta: { content: "lo" } },
      { delta: { toolCalls: [{ callId: "c1", name: "lookup", args: "{\"id\":1}" }] } },
      { usage: { promptTokens: 120, completionTokens: 8, promptCachedTokens: 100 } },
    ];
    expect(await all(modelEventsFromChunks(from(chunks)))).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "tool_call", call: { callId: "c1", name: "lookup", arguments: "{\"id\":1}" } },
      { type: "usage", usage: { inputTokens: 120, outputTokens: 8, cachedInputTokens: 100 } },
    ]);
  });
});

describe("collecting a model stream", () => {
  it("builds the whole response from the stream", async () => {
    const events: RuntimeModelEvent[] = [
      { type: "text", text: "Your order " },
      { type: "text", text: "shipped." },
      { type: "tool_call", call: { callId: "a", name: "first", arguments: "{}" } },
      { type: "tool_call", call: { callId: "b", name: "second", arguments: "{}" } },
    ];
    expect(await collectModelStream(from(events), new AbortController().signal)).toEqual({
      text: "Your order shipped.",
      toolCalls: [
        { callId: "a", name: "first", arguments: "{}" },
        { callId: "b", name: "second", arguments: "{}" },
      ],
    });
  });

  it("keeps the last usage report, which is a running total", async () => {
    const events: RuntimeModelEvent[] = [
      { type: "usage", usage: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 0 } },
      { type: "text", text: "ok" },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 } },
    ];
    expect((await collectModelStream(from(events), new AbortController().signal)).usage)
      .toEqual({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 });
  });

  it("refuses a stream that finishes after the signal fired, so a stale answer never reaches speech", async () => {
    const controller = new AbortController();
    async function* aborting(): AsyncIterable<RuntimeModelEvent> {
      yield { type: "text", text: "stale" };
      controller.abort();
      yield { type: "text", text: " answer" };
    }
    await expect(collectModelStream(aborting(), controller.signal)).rejects.toThrow(/aborted/i);
  });
});
