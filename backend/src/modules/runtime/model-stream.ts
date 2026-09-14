import type {
  RuntimeModelEvent,
  RuntimeModelResponse,
  RuntimeModelUsage,
  RuntimeToolCall,
} from "./runtime-adapters.js";

/**
 * Collects a model stream into the whole response the session consumes today.
 *
 * One implementation for every adapter, so `generate()` cannot drift between providers: an
 * adapter only has to stream, and the complete-response view follows. Text deltas concatenate in
 * order; tool calls keep their order; the last usage report wins, because a provider that reports
 * usage more than once reports running totals, not increments.
 *
 * Aborts are honoured between events. A stream that finishes after the signal fired is refused
 * rather than returned, so a stale answer can never reach speech or history.
 */
export async function collectModelStream(
  events: AsyncIterable<RuntimeModelEvent>,
  signal: AbortSignal,
): Promise<RuntimeModelResponse & { usage?: RuntimeModelUsage }> {
  let text = "";
  const toolCalls: RuntimeToolCall[] = [];
  let usage: RuntimeModelUsage | undefined;
  for await (const event of events) {
    if (signal.aborted) break;
    if (event.type === "text") text += event.text;
    else if (event.type === "tool_call") toolCalls.push(event.call);
    else if (event.type === "usage") usage = event.usage;
  }
  if (signal.aborted) throw new DOMException("Model generation aborted.", "AbortError");
  return usage === undefined ? { text, toolCalls } : { text, toolCalls, usage };
}

/** The provider-neutral shape of one streamed chunk, as the LiveKit plugins report it. */
export type ProviderChatChunk = {
  readonly delta?: {
    readonly content?: string;
    readonly toolCalls?: readonly { readonly callId: string; readonly name: string; readonly args: string }[];
  };
  readonly usage?: { readonly promptTokens: number; readonly completionTokens: number; readonly promptCachedTokens: number };
};

/**
 * Maps provider chunks to runtime events.
 *
 * An empty text delta is dropped rather than forwarded: it carries nothing, and a consumer that
 * treated "a delta arrived" as "speech can start" would start on nothing.
 */
export async function* modelEventsFromChunks(chunks: AsyncIterable<ProviderChatChunk>): AsyncIterable<RuntimeModelEvent> {
  for await (const chunk of chunks) {
    const content = chunk.delta?.content;
    if (content) yield { type: "text", text: content };
    for (const call of chunk.delta?.toolCalls ?? []) {
      yield { type: "tool_call", call: { callId: call.callId, name: call.name, arguments: call.args } };
    }
    if (chunk.usage) {
      yield {
        type: "usage",
        usage: {
          inputTokens: chunk.usage.promptTokens,
          outputTokens: chunk.usage.completionTokens,
          cachedInputTokens: chunk.usage.promptCachedTokens,
        },
      };
    }
  }
}
