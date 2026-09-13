import { llm } from "@livekit/agents";
import { LLM } from "@livekit/agents-plugin-openai";
import { collectModelStream, modelEventsFromChunks } from "../model-stream.js";
import type {
  RuntimeModelEvent,
  RuntimeModelRequest,
  RuntimeModelResponse,
  StreamingModelAdapter,
} from "../runtime-adapters.js";

/**
 * Tool calls are ADVERTISED here but never executed here.
 *
 * The plugin's `execute` hook is required by its type but is deliberately unreachable: this
 * adapter only ever reads the chat stream, which carries the requested calls for the session to
 * run. Executing inside the adapter would put tool side effects outside the session's abort and
 * barge-in control, so it throws rather than quietly working.
 */
function advertise(tools: RuntimeModelRequest["tools"]) {
  return (tools ?? []).map((definition) =>
    llm.tool({
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters as never,
      execute: async () => {
        throw new Error("Runtime tools are executed by the session, never inside the model adapter.");
      },
    }),
  );
}

/** Rebuilds provider chat state from the session's neutral history. */
function buildContext(input: RuntimeModelRequest): llm.ChatContext {
  const context = llm.ChatContext.empty();
  if (input.systemPrompt) context.addMessage({ role: "system", content: input.systemPrompt });

  for (const message of input.messages) {
    if (message.role === "tool") {
      context.insert(
        llm.FunctionCallOutput.create({
          callId: message.toolCallId ?? "",
          output: message.content,
          isError: message.isError === true,
        }),
      );
      continue;
    }
    // An assistant turn that requested tools may carry no spoken text. Adding an empty
    // message would leave a blank turn in provider state, so only real content is added.
    if (message.content.trim()) {
      context.addMessage({ role: message.role, content: message.content });
    }
    for (const call of message.toolCalls ?? []) {
      context.insert(llm.FunctionCall.create({ callId: call.callId, name: call.name, args: call.arguments }));
    }
  }
  return context;
}

export class OpenAIModelAdapter implements StreamingModelAdapter {
  constructor(private readonly apiKey: string) {}

  /**
   * Streams the reply as the provider produces it.
   *
   * The provider stream is closed however this ends -- completion, an abort, or a consumer that
   * stops reading -- so a barge-in never leaves a request generating tokens nobody will hear.
   */
  async *stream(input: RuntimeModelRequest, signal: AbortSignal): AsyncIterable<RuntimeModelEvent> {
    if (signal.aborted) throw new DOMException("Model generation aborted.", "AbortError");
    const tools = advertise(input.tools);
    const model = new LLM({
      apiKey: this.apiKey,
      model: input.model,
      temperature: input.temperature,
      ...(input.maxTokens === undefined ? {} : { maxCompletionTokens: input.maxTokens }),
    });
    const chat = model.chat({ chatCtx: buildContext(input), ...(tools.length ? { toolCtx: tools } : {}) });
    const abort = (): void => chat.close();
    signal.addEventListener("abort", abort, { once: true });
    try {
      for await (const event of modelEventsFromChunks(chat)) {
        if (signal.aborted) break;
        yield event;
      }
      if (signal.aborted) throw new DOMException("Model generation aborted.", "AbortError");
    } finally {
      signal.removeEventListener("abort", abort);
      chat.close();
      await model.aclose().catch(() => undefined);
    }
  }

  async generate(input: RuntimeModelRequest, signal: AbortSignal): Promise<RuntimeModelResponse> {
    const { text, toolCalls } = await collectModelStream(this.stream(input, signal), signal);
    return { text, toolCalls };
  }
}
