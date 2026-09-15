import { createHash, createHmac, randomBytes } from "node:crypto";
import { encryptJsonPaths } from "../../common/security/json-field-encryption.js";
import type { AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";
import type { RuntimeToolCall, RuntimeToolDefinition } from "./runtime-adapters.js";
import { MAX_TOOL_REQUEST_BYTES, type RuntimeHttpToolClient } from "./runtime-http-tool-client.js";
import {
  decodeToolCallResponse,
  encodeToolCallEnvelope,
  type ServerSpokenLine,
  type ToolInvocationContext,
} from "./tool-call-codecs.js";
import { RUNTIME_SERVER_SIGNATURE_HEADER } from "./tool-call-routing.js";
import type { ResolvedRuntimeTool, ResolvedVoicemailTool } from "./runtime-tool-resolution.service.js";
import { renderTemplate, renderTemplateStrict, readTemplatePath } from "./runtime-template.js";
import { planToolLifecycle, type ToolLifecyclePlan } from "./runtime-tool-messages.js";
import { RuntimeVariableBag } from "./runtime-variable-bag.js";

/**
 * Tool types this runtime can actually execute.
 *
 * `transferCall` and `dtmf` are telephony and have no transport yet; `ghl` and `make` are
 * integrations. Advertising a tool the runtime cannot perform would let the model promise the
 * caller something that silently never happens, so the unsupported ones are refused at
 * admission rather than offered and ignored.
 */
export const EXECUTABLE_TOOL_TYPES = new Set(["endCall"]);
export const MAX_EFFECTIVE_RUNTIME_TOOLS = 100;

/** A model-visible name. The model emits it verbatim, so it must be a callable identifier. */
const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_TOOL_ARGUMENT_BYTES = 64 * 1024;

export type RuntimeToolOutcome = {
  /** Fed back to the model as the tool result. */
  output: string;
  /** The runtime could not complete the call; the model is told so it can recover verbally. */
  isError?: boolean;
  /** The tool's purpose is to end the conversation. */
  endsCall?: boolean;
  /**
   * The call reached a machine and a voicemail Tool ran. `message` is spoken by the session
   * before it ends the call; null ends it without leaving one (`skip`). Implies `endsCall`.
   */
  voicemail?: { message: string | null };
  /**
   * A line the Tool's server asked to be spoken for this call, in place of the configured
   * complete/failed line. Server-owned and deterministic per call, so it belongs to the trusted lane.
   */
  spokenLine?: ServerSpokenLine;
};

/**
 * When words the model speaks beside a Tool call may be played -- the realtime tool/speech invariant.
 *
 * - `safe-preamble`: nothing the words say depends on the Tool's result; they may play at once.
 * - `after-result`: the words may claim something the result decides; they play only after it.
 * - `exclusive`: the Tool owns the call's audio (a mailbox); model words never play, and only the
 *   Tool-authorized audio does.
 * - `handoff-gated`: a Squad handoff. Words before the call streams as a preamble; from the moment
 *   the call appears in the stream, no further model words play, and what the caller hears about
 *   the transfer comes only from its configured lifecycle messages (start, delayed, failed,
 *   complete). Advertising one never holds the turn.
 *
 * Declared per Tool where the Tool is built, never inferred from what the model said.
 */
export type SpeechPolicy = "safe-preamble" | "after-result" | "exclusive" | "handoff-gated";

/** Declared policies for inline snapshot Tool types. Every executable type must appear here. */
export const INLINE_TOOL_SPEECH_POLICIES: Readonly<Record<string, SpeechPolicy>> = {
  // A farewell before hanging up asserts nothing a result could contradict.
  endCall: "safe-preamble",
};

export type RuntimeToolSet = {
  definitions: readonly RuntimeToolDefinition[];
  /** The same call-scoped bag used by prompts and handoffs. */
  variableBag?: RuntimeVariableBag;
  /**
   * Runs one call. `invocation` is what the session knows about the call right now; a Tool that sends
   * a tool-call envelope shares from it only what its opt-ins and organization policy allow, and
   * without it shares nothing conversational.
   */
  execute(call: RuntimeToolCall, invocation?: ToolInvocationContext): Promise<RuntimeToolOutcome>;
  /** The declared speech policy of an advertised Tool; `undefined` for a name never advertised. */
  speechPolicy(name: string): SpeechPolicy | undefined;
  /**
   * The lifecycle lines one call of this Tool speaks, from its frozen version; null for a Tool that
   * has no lifecycle speech (inline, voicemail, or never advertised).
   */
  lifecycle?(call: RuntimeToolCall, language: string): ToolLifecyclePlan | null;
};

/** Methods that carry the model's arguments as a JSON body rather than as query parameters. */
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);

/**
 * Parses the arguments the model emitted.
 *
 * The model produces this string, so it can be malformed or carry prototype keys -- `JSON.parse`
 * really does create `__proto__` as an own property. Anything unusable becomes a bounded Tool
 * error rather than an exception: a badly-formed tool call is a model mistake to report, not a
 * reason to drop a live call.
 */
function parseArguments(raw: string): Record<string, unknown> | typeof INVALID_VALUE {
  if (!raw.trim()) return {};
  if (Buffer.byteLength(raw, "utf8") > MAX_TOOL_ARGUMENT_BYTES) return INVALID_VALUE;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return INVALID_VALUE;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return INVALID_VALUE;
  const safe = copySafeJson(parsed, 0);
  return safe === INVALID_VALUE || !safe || typeof safe !== "object" || Array.isArray(safe)
    ? INVALID_VALUE
    : safe as Record<string, unknown>;
}

/** Copies model JSON into fresh plain containers while removing prototype keys at every depth. */
function copySafeJson(value: unknown, depth: number): unknown | typeof INVALID_VALUE {
  if (depth > 20) return INVALID_VALUE;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const output: unknown[] = [];
    for (const item of value) {
      const copied = copySafeJson(item, depth + 1);
      if (copied === INVALID_VALUE) return INVALID_VALUE;
      output.push(copied);
    }
    return output;
  }
  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const copied = copySafeJson(child, depth + 1);
    if (copied === INVALID_VALUE) return INVALID_VALUE;
    output[key] = copied;
  }
  return output;
}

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

/** Secret-free reasons a complete admitted Tool set cannot be exposed to one model. */
export function runtimeToolSetIssues(
  snapshot: AssistantVersionSnapshot,
  reusable: readonly ResolvedRuntimeTool[] = [],
  voicemail: readonly ResolvedVoicemailTool[] = [],
): string[] {
  const issues: string[] = [];
  const names = new Set<string>();
  for (const tool of snapshot.tools) {
    if (!tool.enabled || !EXECUTABLE_TOOL_TYPES.has(tool.type)) continue;
    const name = modelName(tool);
    if (names.has(name)) issues.push("duplicate_inline_tool_name");
    names.add(name);
  }
  // An `assistant`-mode voicemail Tool speaks the Assistant's own message. With none authored
  // it would speak nothing at all, so it is refused HERE -- the first place that can see both
  // the Tool and the snapshot -- and the Call never starts, rather than reaching a mailbox
  // and leaving silence on it.
  if (voicemail.some((tool) => tool.mode === "assistant") && !snapshot.advanced.voicemailMessage?.trim()) {
    issues.push("voicemail_assistant_message_empty");
  }
  for (const tool of [...reusable, ...voicemail]) {
    if (!TOOL_NAME_PATTERN.test(tool.name)) {
      issues.push("invalid_reusable_tool_name");
      continue;
    }
    if (names.has(tool.name)) issues.push("duplicate_model_tool_name");
    names.add(tool.name);
  }
  if (names.size > MAX_EFFECTIVE_RUNTIME_TOOLS) issues.push("too_many_runtime_tools");
  return issues;
}

/**
 * Builds the tool set for one admitted version.
 *
 * Only enabled tools are advertised: a disabled tool the model can still call is a control the
 * customer believes they turned off.
 */
export function buildRuntimeToolSet(
  snapshot: AssistantVersionSnapshot,
  http?: {
    tools: readonly ResolvedRuntimeTool[];
    /** Published voicemail Tools. Absent where the caller resolved no reusable Tools. */
    voicemail?: readonly ResolvedVoicemailTool[];
    client: RuntimeHttpToolClient;
    context?: { callId: string; sessionId: string };
    variableBag?: RuntimeVariableBag;
  },
): RuntimeToolSet {
  if (runtimeToolSetIssues(snapshot, http?.tools, http?.voicemail).length > 0) {
    throw new Error("The admitted runtime Tool set has invalid or ambiguous model names.");
  }
  const byName = new Map<string, AssistantVersionSnapshot["tools"][number]>();
  const definitions: RuntimeToolDefinition[] = [];

  for (const tool of snapshot.tools) {
    if (!tool.enabled || !EXECUTABLE_TOOL_TYPES.has(tool.type)) continue;
    const name = modelName(tool);
    byName.set(name, tool);
    definitions.push({
      name,
      description: tool.description.trim() || describe(tool.type),
      parameters: NO_ARGUMENTS,
    });
  }

  // Reusable HTTP Tools resolved from the version this Call was admitted with. Added after the
  // inline tools. Name uniqueness was asserted above, so nothing admitted is silently dropped.
  const httpByName = new Map<string, ResolvedRuntimeTool>();
  /** Per-call state: shared with this Call's prompts/handoffs, never with another caller. */
  const variableBag = http?.variableBag ?? new RuntimeVariableBag();
  if (http?.context) {
    variableBag.merge({ call: { id: http.context.callId }, runtime: { sessionId: http.context.sessionId } }, {
      source: "SYSTEM",
      trust: "server",
      allowProtected: true,
      operationId: "runtime-tool-context",
    });
  }
  const oauthTokens = new Map<string, { value: string; expiresAt: number }>();
  for (const resolved of http?.tools ?? []) {
    httpByName.set(resolved.name, resolved);
    definitions.push({
      name: resolved.name,
      description: resolved.description.trim() || `Call the ${resolved.name} tool.`,
      parameters: resolved.parameters,
    });
  }
  const voicemailByName = new Map<string, ResolvedVoicemailTool>();
  for (const resolved of http?.voicemail ?? []) {
    voicemailByName.set(resolved.name, resolved);
    definitions.push({
      name: resolved.name,
      description: resolved.description.trim() || describe("voicemail"),
      parameters: NO_ARGUMENTS,
    });
  }

  return {
    definitions,
    variableBag,
    speechPolicy(name: string): SpeechPolicy | undefined {
      // A reusable HTTP Tool returns external data, and the words beside it may claim what that
      // data decides.
      if (httpByName.has(name)) return "after-result";
      // A mailbox is recording: only the configured message may reach it.
      if (voicemailByName.has(name)) return "exclusive";
      const tool = byName.get(name);
      return tool ? INLINE_TOOL_SPEECH_POLICIES[tool.type] : undefined;
    },
    lifecycle(call: RuntimeToolCall, language: string): ToolLifecyclePlan | null {
      const remote = httpByName.get(call.name);
      if (!remote) return null;
      return planToolLifecycle(remote.messages, {
        arguments: call.arguments,
        variables: variableBag.snapshot(),
        language,
        async: remote.async,
      });
    },
    async execute(call: RuntimeToolCall, invocation?: ToolInvocationContext): Promise<RuntimeToolOutcome> {
      const remote = httpByName.get(call.name);
      if (remote && http) {
        return executeHttpTool(remote, call, http.client, variableBag, oauthTokens, http.context, invocation);
      }
      const mailbox = voicemailByName.get(call.name);
      if (mailbox) return executeVoicemailTool(mailbox, variableBag, snapshot.advanced.voicemailMessage ?? "");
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
  if (type === "endCall") return "End the call once the conversation is complete.";
  if (type === "voicemail") return "Leave a voicemail message when you determine the call reached voicemail.";
  return `Perform the ${type} action.`;
}

/**
 * Leaves the configured message and ends the call.
 *
 * The script is rendered strictly against the SAME call-scoped bag prompts use, so a campaign
 * contact's variables reach it with no second template system. A script that cannot render in
 * full is NOT spoken: a voicemail cannot be taken back, and "Hi, this is {{company}}" on a
 * customer's mailbox is worse than none. The model is told instead, and the call stays up so
 * it can recover -- typically with endCall.
 */
function executeVoicemailTool(
  tool: ResolvedVoicemailTool,
  variables: RuntimeVariableBag,
  assistantMessage: string,
): RuntimeToolOutcome {
  if (tool.mode === "skip") {
    return { output: "Voicemail reached. Ending the call without leaving a message.", endsCall: true, voicemail: { message: null } };
  }
  // `assistant` mode speaks the Assistant's own message, from the snapshot this Call was
  // admitted with -- never whatever the Assistant says today.
  const source = tool.mode === "assistant" ? assistantMessage : tool.script;
  const rendered = renderTemplateStrict(source, variables.snapshot());
  if (!rendered.ok) {
    return {
      output: rendered.reason === "unresolved_variables"
        ? "The voicemail message references values that are not set for this call, so it was not left."
        : "The voicemail message could not be prepared, so it was not left.",
      isError: true,
    };
  }
  const message = rendered.text.trim();
  if (message === "") {
    return { output: "The voicemail message rendered empty, so it was not left.", isError: true };
  }
  return { output: "Voicemail message left. The call is ending.", endsCall: true, voicemail: { message } };
}

/**
 * Runs one reusable HTTP Tool and turns the response into something the model can use.
 *
 * The result is deliberately plain text: it goes straight into a model context, so it carries
 * the status and body and nothing else -- never the URL, never the request headers, which hold
 * the customer's secrets.
 */
async function executeHttpTool(
  tool: ResolvedRuntimeTool,
  call: RuntimeToolCall,
  client: RuntimeHttpToolClient,
  variables: RuntimeVariableBag,
  oauthTokens: Map<string, { value: string; expiresAt: number }>,
  context?: { callId: string; sessionId: string },
  invocation?: ToolInvocationContext,
): Promise<RuntimeToolOutcome> {
  // Static fields are applied LAST so the model cannot override them.
  const args = parseArguments(call.arguments);
  if (args === INVALID_VALUE || !modelArgumentsMatchSchema(args, tool.parameters)) {
    return { output: `The ${call.name} tool arguments did not satisfy its published schema.`, isError: true };
  }
  for (const field of tool.staticFields) {
    const rendered = resolveStaticField(field, variables);
    if (rendered === INVALID_VALUE) {
      return { output: `The ${call.name} tool configuration could not resolve a static field.`, isError: true };
    }
    args[field.key] = rendered;
  }

  const encrypted = encryptConfiguredPaths(args, tool);
  if (encrypted === INVALID_VALUE) {
    return { output: `The ${call.name} tool could not encrypt its configured request fields.`, isError: true };
  }
  // Validation, static fields and encryption above are shared by every protocol; only how the call
  // is framed and how the answer is read differ.
  if (tool.protocol !== "direct") {
    return executeEnvelopeTool(tool, call, encrypted, client, variables, oauthTokens, context, invocation);
  }

  const url = new URL(tool.url);
  let body: string | undefined;

  if (BODY_METHODS.has(tool.method)) {
    body = JSON.stringify(encrypted);
  } else {
    // GET and DELETE carry arguments as query parameters. URLSearchParams encodes them, so a
    // value cannot break out into another parameter or into the path.
    for (const [key, value] of Object.entries(encrypted)) {
      url.searchParams.set(key, typeof value === "string" ? value : JSON.stringify(value));
    }
  }

  const headers: Record<string, string> = {
    ...tool.headers,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  };
  headers["idempotency-key"] = `acalys_tool_${createHash("sha256")
    .update(`${context?.callId ?? "call"}:\0${tool.versionId}:\0${call.callId}`)
    .digest("hex")}`;

  const authFailure = await applyAuthentication(
    tool,
    { method: tool.method, path: `${url.pathname}${url.search}`, body: body ?? "" },
    headers,
    client,
    oauthTokens,
  );
  if (authFailure) {
    return { output: `The ${call.name} tool could not authenticate its request: ${authFailure}`, isError: true };
  }

  const result = await client.send({
    url: url.toString(),
    method: tool.method,
    headers,
    ...(body === undefined ? {} : { body }),
    timeoutMs: tool.timeoutMs,
    requireStaticEgress: tool.requireStaticEgress,
  });

  if (result.outcome === "error") {
    // The model hears that the tool failed and can say so, rather than the call dropping.
    return { output: `The ${call.name} tool could not be reached: ${result.reason}`, isError: true };
  }
  const suffix = result.truncated ? " (response truncated)" : "";
  const succeeded = result.statusCode >= 200 && result.statusCode < 300;
  if (succeeded && (tool.responseVariables.length > 0 || tool.aliases.length > 0)) {
    const extractionFailure = extractResponseVariables(tool, result.body, result.truncated, variables, call.callId);
    if (extractionFailure) {
      return {
        output: `HTTP ${result.statusCode} - response variable contract failed: ${extractionFailure}`,
        isError: true,
      };
    }
  }
  return {
    output: `HTTP ${result.statusCode}${suffix}\n${result.body}`.slice(0, 32_000),
    ...(succeeded ? {} : { isError: true }),
  };
}

/**
 * A Function Tool call sent as a tool-call envelope.
 *
 * The same pinned transport, credentials, idempotency key and limits as a direct call; the request is
 * always a POST of the envelope, and the answer is read from the envelope response by this call's id.
 */
async function executeEnvelopeTool(
  tool: ResolvedRuntimeTool,
  call: RuntimeToolCall,
  args: Record<string, unknown>,
  client: RuntimeHttpToolClient,
  variables: RuntimeVariableBag,
  oauthTokens: Map<string, { value: string; expiresAt: number }>,
  context: { callId: string; sessionId: string } | undefined,
  invocation: ToolInvocationContext | undefined,
): Promise<RuntimeToolOutcome> {
  const protocol = tool.protocol as Exclude<ResolvedRuntimeTool["protocol"], "direct">;
  // Without a session context nothing conversational is shared: an unknown compliance mode never
  // permits disclosure.
  const effectiveContext: ToolInvocationContext = invocation ?? {
    callId: context?.callId ?? "unknown",
    callType: null,
    assistant: { id: null, name: "", versionId: "" },
    complianceMode: undefined,
    privacyMode: true,
    customer: null,
    phoneNumber: null,
    conversation: [],
    variables: {},
  };
  const body = encodeToolCallEnvelope({
    protocol,
    toolCallId: call.callId,
    arguments: args,
    tool: {
      toolId: tool.toolId,
      versionId: tool.versionId,
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: tool.parameters.additionalProperties === false,
    },
    shared: tool.sharedContext,
    context: effectiveContext,
    now: new Date(),
    maxBytes: MAX_TOOL_REQUEST_BYTES,
  });
  if (body === null) {
    return { output: `The ${call.name} tool request exceeds the size limit even without shared context.`, isError: true };
  }

  const url = new URL(tool.url);
  const headers: Record<string, string> = { ...tool.headers, "content-type": "application/json" };
  headers["idempotency-key"] = `acalys_tool_${createHash("sha256")
    .update(`${context?.callId ?? "call"}:\0${tool.versionId}:\0${call.callId}`)
    .digest("hex")}`;
  const authFailure = await applyAuthentication(
    tool,
    { method: "POST", path: `${url.pathname}${url.search}`, body },
    headers,
    client,
    oauthTokens,
  );
  if (authFailure) {
    return { output: `The ${call.name} tool could not authenticate its request: ${authFailure}`, isError: true };
  }
  if (tool.signingSecret) {
    // The inherited Runtime Server's own signing secret, over the exact bytes that leave, so the
    // server verifies a tool call the way it verifies anything else Acalys sends it.
    const timestamp = Math.floor(Date.now() / 1_000).toString();
    const signature = createHmac("sha256", tool.signingSecret).update(`${timestamp}.${body}`).digest("hex");
    headers[RUNTIME_SERVER_SIGNATURE_HEADER] = `t=${timestamp},v1=${signature}`;
  }

  const result = await client.send({
    url: url.toString(),
    method: "POST",
    headers,
    body,
    timeoutMs: tool.timeoutMs,
    requireStaticEgress: tool.requireStaticEgress,
  });
  if (result.outcome === "error") {
    return { output: `The ${call.name} tool could not be reached: ${result.reason}`, isError: true };
  }

  const decoded = decodeToolCallResponse({
    protocol,
    toolCallId: call.callId,
    statusCode: result.statusCode,
    body: result.body,
    truncated: result.truncated,
  });
  if (decoded.kind === "invalid") {
    return { output: `The ${call.name} tool server did not return a usable result: ${decoded.reason}`, isError: true };
  }
  if (decoded.kind === "error") {
    return { output: decoded.output, isError: true, ...(decoded.spokenLine ? { spokenLine: decoded.spokenLine } : {}) };
  }
  if (tool.responseVariables.length > 0 || tool.aliases.length > 0) {
    // Variables are read from the result the server returned, not from the envelope around it.
    const extractionFailure = decoded.payload === undefined
      ? "the result is not JSON"
      : extractResponseVariables(tool, JSON.stringify(decoded.payload), false, variables, call.callId);
    if (extractionFailure) {
      return { output: `The ${call.name} tool result failed its response variable contract: ${extractionFailure}`, isError: true };
    }
  }
  return { output: decoded.output, ...(decoded.spokenLine ? { spokenLine: decoded.spokenLine } : {}) };
}

const INVALID_VALUE = Symbol("invalid-runtime-tool-value");
const MISSING = Symbol("missing-runtime-tool-value");
const FULL_TEMPLATE = /^\s*{{\s*([A-Za-z_][A-Za-z0-9_.-]{0,255})\s*}}\s*$/;

/**
 * Validates the deliberately small JSON-Schema subset Acalys publishes to the model.
 *
 * This is a second boundary after model structured-output handling: a malformed provider
 * response or adapter regression must not become an HTTP request with missing/forged fields.
 */
function modelArgumentsMatchSchema(args: Record<string, unknown>, schema: Record<string, unknown>): boolean {
  if (schema.type !== "object") return false;
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return false;
  const definitions = properties as Record<string, unknown>;
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (required.some((name) => typeof name !== "string" || !Object.hasOwn(args, name))) return false;
  if (schema.additionalProperties === false && Object.keys(args).some((name) => !Object.hasOwn(definitions, name))) {
    return false;
  }
  for (const [name, value] of Object.entries(args)) {
    const rawDefinition = definitions[name];
    // Non-strict schemas allow additional properties; bounded JSON parsing still applies.
    if (rawDefinition === undefined) continue;
    if (!rawDefinition || typeof rawDefinition !== "object" || Array.isArray(rawDefinition)) return false;
    const definition = rawDefinition as Record<string, unknown>;
    if (!matchesJsonSchemaType(value, definition.type)) return false;
    if (Array.isArray(definition.enum) && !definition.enum.some((candidate) => Object.is(candidate, value))) return false;
  }
  return true;
}

function matchesJsonSchemaType(value: unknown, type: unknown): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "boolean") return typeof value === "boolean";
  if (type === "array") return Array.isArray(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  return false;
}

function resolveStaticField(
  field: ResolvedRuntimeTool["staticFields"][number],
  variables: RuntimeVariableBag,
): unknown | typeof INVALID_VALUE {
  let raw: unknown = field.value;
  if (field.type === "Object") {
    try {
      raw = JSON.parse(field.value);
    } catch {
      return INVALID_VALUE;
    }
    raw = renderNested(raw, variables.snapshot());
  } else {
    raw = renderString(field.value, variables.snapshot());
  }
  if (raw === INVALID_VALUE) return raw;

  if (field.type === "String") {
    if (typeof raw === "string") return raw;
    return raw === null ? "null" : typeof raw === "object" ? JSON.stringify(raw) : String(raw);
  }
  if (field.type === "Number") {
    const value = typeof raw === "number" ? raw : Number(String(raw).trim());
    return Number.isFinite(value) ? value : INVALID_VALUE;
  }
  if (field.type === "Boolean") {
    if (typeof raw === "boolean") return raw;
    const value = String(raw).trim().toLowerCase();
    if (value === "true") return true;
    if (value === "false") return false;
    return INVALID_VALUE;
  }
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : INVALID_VALUE;
}

function renderNested(value: unknown, variables: Record<string, unknown>): unknown | typeof INVALID_VALUE {
  if (typeof value === "string") return renderString(value, variables);
  if (Array.isArray(value)) {
    const rendered = value.map((item) => renderNested(item, variables));
    return rendered.some((item) => item === INVALID_VALUE) ? INVALID_VALUE : rendered;
  }
  if (value && typeof value === "object") {
    const rendered: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === "__proto__" || key === "prototype" || key === "constructor") return INVALID_VALUE;
      const next = renderNested(child, variables);
      if (next === INVALID_VALUE) return INVALID_VALUE;
      rendered[key] = next;
    }
    return rendered;
  }
  return value;
}

function renderString(value: string, variables: Record<string, unknown>): unknown | typeof INVALID_VALUE {
  const full = FULL_TEMPLATE.exec(value);
  if (full && !value.includes("|")) {
    const exact = readTemplatePath(variables, full[1]!);
    return exact === undefined ? INVALID_VALUE : exact;
  }
  const rendered = renderTemplate(value, variables);
  return /{{[\s\S]*}}/.test(rendered) ? INVALID_VALUE : rendered;
}

/**
 * Encrypts selected values with an Acalys-owned, versioned envelope.
 *
 * HKDF derives a purpose-specific key, every field gets a random 96-bit IV, and the path is
 * authenticated as AAD so ciphertext cannot be moved to another field without detection.
 */
function encryptConfiguredPaths(
  input: Record<string, unknown>,
  tool: ResolvedRuntimeTool,
): Record<string, unknown> | typeof INVALID_VALUE {
  if (tool.encryptedPaths.length === 0) return input;
  if (!tool.credential) return INVALID_VALUE;
  try {
    return encryptJsonPaths(input, tool.encryptedPaths, tool.credential);
  } catch {
    // Missing/oversized paths and disabled encryption all fail the invocation closed. The
    // model sees a bounded Tool error; no selected field is silently sent as plaintext.
    return INVALID_VALUE;
  }
}

async function applyAuthentication(
  tool: ResolvedRuntimeTool,
  request: { method: string; path: string; body: string },
  headers: Record<string, string>,
  client: RuntimeHttpToolClient,
  oauthTokens: Map<string, { value: string; expiresAt: number }>,
): Promise<string | null> {
  const credential = tool.credential;
  if (!credential) return null;
  if (credential.kind === "bearer") {
    headers.authorization = `Bearer ${credential.secret}`;
    return null;
  }
  if (credential.kind === "oauth2") {
    const cached = oauthTokens.get(credential.id);
    if (cached && cached.expiresAt > Date.now() + 5_000) {
      headers.authorization = `Bearer ${cached.value}`;
      return null;
    }
    const token = await requestOAuthToken(tool, client);
    if (typeof token === "string") return token;
    oauthTokens.set(credential.id, token);
    headers.authorization = `Bearer ${token.value}`;
    return null;
  }

  const timestamp = Math.floor(Date.now() / 1_000).toString();
  const nonce = randomBytes(16).toString("base64url");
  const bodyHash = createHash("sha256").update(request.body).digest("hex");
  const canonical = [request.method, request.path, bodyHash, timestamp, nonce].join("\n");
  const signature = createHmac("sha256", credential.secret).update(canonical).digest("hex");
  headers["x-acalys-signature-version"] = "v1";
  headers["x-acalys-timestamp"] = timestamp;
  headers["x-acalys-nonce"] = nonce;
  headers["x-acalys-content-sha256"] = bodyHash;
  headers["x-acalys-signature"] = `v1=${signature}`;
  return null;
}

async function requestOAuthToken(
  tool: ResolvedRuntimeTool,
  client: RuntimeHttpToolClient,
): Promise<{ value: string; expiresAt: number } | string> {
  const credential = tool.credential!;
  if (!credential.tokenUrl || !credential.clientId) return "OAuth2 credential configuration is incomplete";
  const form = new URLSearchParams({ grant_type: "client_credentials" });
  if (credential.scope?.trim()) form.set("scope", credential.scope.trim());
  const result = await client.send({
    url: credential.tokenUrl,
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${credential.clientId}:${credential.secret}`, "utf8").toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
    timeoutMs: Math.min(tool.timeoutMs, 15_000),
    requireStaticEgress: tool.requireStaticEgress,
  });
  if (result.outcome === "error") return "the token endpoint could not be reached";
  if (result.statusCode < 200 || result.statusCode >= 300 || result.truncated) {
    return "the token endpoint rejected the request";
  }
  let payload: unknown;
  try {
    payload = JSON.parse(result.body);
  } catch {
    return "the token endpoint returned invalid JSON";
  }
  if (!payload || typeof payload !== "object") return "the token endpoint returned an invalid token";
  const record = payload as Record<string, unknown>;
  if (
    typeof record.access_token !== "string"
    || record.access_token.length < 1
    || record.access_token.length > 8_192
    || /[\r\n\0]/.test(record.access_token)
  ) {
    return "the token endpoint returned an invalid token";
  }
  if (record.token_type !== undefined && String(record.token_type).toLowerCase() !== "bearer") {
    return "the token endpoint returned an unsupported token type";
  }
  const expiresIn = typeof record.expires_in === "number" && Number.isFinite(record.expires_in)
    ? Math.max(0, Math.min(record.expires_in, 86_400))
    : 0;
  return {
    value: record.access_token,
    expiresAt: expiresIn > 0 ? Date.now() + expiresIn * 1_000 - 5_000 : Date.now(),
  };
}

function extractResponseVariables(
  tool: ResolvedRuntimeTool,
  body: string,
  truncated: boolean,
  variables: RuntimeVariableBag,
  toolCallId: string,
): string | null {
  if (truncated) return "the body was truncated";
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return "the body is not JSON";
  }
  const pending = new Map<string, unknown>();
  for (const variable of tool.responseVariables) {
    const value = readPath(payload, normalizePath(variable.name));
    if (value === MISSING) {
      if (variable.required) return `required variable "${variable.name}" is missing`;
      continue;
    }
    if (!matchesDeclaredType(value, variable.type)) {
      return `variable "${variable.name}" has the wrong type`;
    }
    pending.set(variable.name, value);
  }
  for (const alias of tool.aliases) {
    const value = readPath(payload, normalizePath(alias.from));
    if (value !== MISSING) pending.set(alias.to, value);
  }
  for (const [name, value] of pending) {
    variables.set(name, value, {
      source: "TOOL_EXTRACTION",
      trust: "external",
      operationId: `tool:${tool.versionId}:${toolCallId}:${name}`,
    });
  }
  return null;
}

function matchesDeclaredType(value: unknown, type: ResolvedRuntimeTool["responseVariables"][number]["type"]): boolean {
  if (type === "String") return typeof value === "string";
  if (type === "Number") return typeof value === "number" && Number.isFinite(value);
  if (type === "Boolean") return typeof value === "boolean";
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizePath(path: string): string[] {
  return (path.startsWith("$.") ? path.slice(2) : path).split(".");
}

function readPath(root: unknown, path: string[]): unknown | typeof MISSING {
  let current = root;
  for (const part of path) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, part)) return MISSING;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function writePath(root: unknown, path: string[], value: unknown): boolean {
  if (path.length === 0) return false;
  let current = root;
  for (const part of path.slice(0, -1)) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, part)) return false;
    current = (current as Record<string, unknown>)[part];
  }
  if (current === null || typeof current !== "object") return false;
  (current as Record<string, unknown>)[path.at(-1)!] = value;
  return true;
}
