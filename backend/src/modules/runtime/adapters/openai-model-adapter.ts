import { llm } from "@livekit/agents";
import { LLM } from "@livekit/agents-plugin-openai";
import type { ModelAdapter, RuntimeModelRequest, RuntimeModelResponse } from "../runtime-adapters.js";

/**
 * Tool calls are ADVERTISED here but never executed here.
 *
 * The plugin's `execute` hook is required by its type but is deliberately unreachable: this
 * adapter only ever calls `chat()` and `collect()`, which return the requested calls for the
 * session to run. Executing inside the adapter would put tool side effects outside the
 * session's abort and barge-in control, so it throws rather than quietly working.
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

export class OpenAIModelAdapter implements ModelAdapter {
  constructor(private readonly apiKey: string) {}

  async generate(input: RuntimeModelRequest, signal: AbortSignal): Promise<RuntimeModelResponse> {
    if (signal.aborted) throw new DOMException("Model generation aborted.", "AbortError");
    const context = buildContext(input);
    const tools = advertise(input.tools);
    const model = new LLM({
      apiKey: this.apiKey,
      model: input.model,
      temperature: input.temperature,
      ...(input.maxTokens === undefined ? {} : { maxCompletionTokens: input.maxTokens }),
    });
    const stream = model.chat({ chatCtx: context, ...(tools.length ? { toolCtx: tools } : {}) });
    const abort = (): void => stream.close();
    signal.addEventListener("abort", abort, { once: true });
    try {
      const response = await stream.collect();
      if (signal.aborted) throw new DOMException("Model generation aborted.", "AbortError");
      return {
        text: response.text,
        toolCalls: response.toolCalls.map((call) => ({
          callId: call.callId,
          name: call.name,
          arguments: call.args,
        })),
      };
    } finally {
      signal.removeEventListener("abort", abort);
      stream.close();
      await model.aclose().catch(() => undefined);
    }
  }
}
