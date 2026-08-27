import type { AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";
import type { RuntimeToolCall, RuntimeToolDefinition } from "./runtime-adapters.js";

/**
 * Tool types this runtime can actually execute.
 *
 * `transferCall` and `dtmf` are telephony and have no transport yet; `ghl` and `make` are
 * integrations. Advertising a tool the runtime cannot perform would let the model promise the
 * caller something that silently never happens, so the unsupported ones are refused at
 * admission rather than offered and ignored.
 */
export const EXECUTABLE_TOOL_TYPES = new Set(["endCall"]);

/** A model-visible name. The model emits it verbatim, so it must be a callable identifier. */
const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type RuntimeToolOutcome = {
  /** Fed back to the model as the tool result. */
  output: string;
  /** The runtime could not complete the call; the model is told so it can recover verbally. */
  isError?: boolean;
  /** The tool's purpose is to end the conversation. */
  endsCall?: boolean;
};

export type RuntimeToolSet = {
  definitions: readonly RuntimeToolDefinition[];
  execute(call: RuntimeToolCall): Promise<RuntimeToolOutcome>;
};

/** Empty JSON Schema object: a tool that takes no arguments still needs a schema. */
const NO_ARGUMENTS: Record<string, unknown> = { type: "object", properties: {}, additionalProperties: false };

/**
 * The model-facing name for a snapshot tool.
 *
 * `functionName` is what the customer chose for a function tool; everything else falls back to
 * a stable name derived from the type, because a display name like "End Call" is not callable.
 */
function modelName(tool: AssistantVersionSnapshot["tools"][number]): string {
  const candidate = tool.functionName?.trim();
  if (candidate && TOOL_NAME_PATTERN.test(candidate)) return candidate;
  return tool.type;
}

/**
 * Builds the tool set for one admitted version.
 *
 * Only enabled tools are advertised: a disabled tool the model can still call is a control the
 * customer believes they turned off.
 */
export function buildRuntimeToolSet(snapshot: AssistantVersionSnapshot): RuntimeToolSet {
  const byName = new Map<string, AssistantVersionSnapshot["tools"][number]>();
  const definitions: RuntimeToolDefinition[] = [];

  for (const tool of snapshot.tools) {
    if (!tool.enabled || !EXECUTABLE_TOOL_TYPES.has(tool.type)) continue;
    const name = modelName(tool);
    // Two tools sharing a name are ambiguous to the model that has to pick one. The first
    // wins deterministically rather than the last silently replacing it.
    if (byName.has(name)) continue;
    byName.set(name, tool);
    definitions.push({
      name,
      description: tool.description.trim() || describe(tool.type),
      parameters: NO_ARGUMENTS,
    });
  }

  return {
    definitions,
    async execute(call: RuntimeToolCall): Promise<RuntimeToolOutcome> {
      const tool = byName.get(call.name);
      // A model can emit a name that was never advertised. That is a model error, not a
      // runtime failure: it is reported back so the model can correct itself, and it must
      // never terminate a live call.
      if (!tool) {
        return { output: `Unknown tool "${call.name}".`, isError: true };
      }
      if (tool.type === "endCall") {
        return { output: "The call is ending.", endsCall: true };
      }
      // Unreachable while EXECUTABLE_TOOL_TYPES holds one entry, but a new type added to that
      // set without an arm here must fail loudly rather than silently do nothing.
      return { output: `Tool type "${tool.type}" has no runtime implementation.`, isError: true };
    },
  };
}

function describe(type: string): string {
  return type === "endCall"
    ? "End the call once the conversation is complete."
    : `Perform the ${type} action.`;
}
