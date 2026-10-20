import { createHash, createHmac, randomBytes } from "node:crypto";
import { encryptJsonPaths } from "../../common/security/json-field-encryption.js";
import type { AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";
import type { RuntimeToolCall, RuntimeToolDefinition } from "./runtime-adapters.js";
import { MAX_TOOL_REQUEST_BYTES, type RuntimeHttpToolClient, type RuntimeHttpToolResult } from "./runtime-http-tool-client.js";
import {
  decodeToolCallResponse,
  encodeToolCallEnvelope,
  sharedSections,
  type DecodedToolResult,
  type ServerSpokenLine,
  type SharedSections,
  type ToolInvocationContext,
} from "./tool-call-codecs.js";
import { asyncToolAcknowledgement, type AsyncToolAcceptor } from "./async-tool-execution.js";
import { nextRetry, type AttemptFailure } from "./tool-retry.js";
import { valueMatchesParameterSchema } from "../tools/parameter-schema.js";
import { renderAliasExpression } from "./response-alias.js";
import { RUNTIME_SERVER_SIGNATURE_HEADER } from "./tool-call-routing.js";
import type { ResolvedControlTool, ResolvedRuntimeTool, ResolvedVoicemailTool } from "./runtime-tool-resolution.service.js";
import type { ResolvedTransferDestination } from "../telephony/transfer/transfer-destination.js";
import { renderTemplate, renderTemplateStrict, readTemplatePath } from "./runtime-template.js";
import { planToolLifecycle, type ToolLifecyclePlan } from "./runtime-tool-messages.js";
import { RuntimeVariableBag } from "./runtime-variable-bag.js";
import { evaluateConditions, type ConditionContext } from "./runtime-conditions.js";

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
  voicemail?: { message: string | null; awaitRecordingCue?: boolean };
  /**
   * Keypad tones for the session to send on the caller's leg, already validated. The session
   * sends them and reports to the model what actually went out.
   */
  dtmf?: { digits: string };
  /** A transfer for the session to carry out to this published destination. */
  transfer?: { destination: ResolvedTransferDestination; toolId: string; toolVersionId: string };
  /** A text for the session to send to the Call's customer (T7 4b). The session reports what happened. */
  sms?: { body: string; to: string | null; fromNumber: string | null; toolId: string; toolVersionId: string; toolCallId: string };
  /**
   * A line the Tool's server asked to be spoken for this call, in place of the configured
   * complete/failed line. Server-owned and deterministic per call, so it belongs to the trusted lane.
   */
  spokenLine?: ServerSpokenLine;
  /**
   * An async Tool was accepted durably and the model was acknowledged. Nothing was sent from the
   * session; the tool-execution worker carries it out, and its result never enters the conversation.
   */
  accepted?: true;
  /**
   * The Tool's rejection plan refused this call (P5). Nothing was sent, accepted or left: a decision, not
   * a failure, so no request-failed line plays and the Call log records it apart from failures.
   */
  rejected?: true;
};

/**
 * What the model is told when a rejection plan refuses a call. Stable and deliberately generic: which
 * condition matched is the customer's policy, and naming it would teach the model how to get around it.
 */
export const TOOL_CALL_REJECTED_OUTPUT = JSON.stringify({
  code: "tool_call_rejected",
  message: "The tool call was rejected by its configured rejection policy.",
});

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
  /**
   * Whether this call is refused by its Tool's rejection plan, decided before anything else happens: no
   * lifecycle line, no request, no async acceptance, no voicemail. Null when the call may run.
   */
  rejection?(call: RuntimeToolCall, context: ConditionContext): RuntimeToolOutcome | null;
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
  control: readonly ResolvedControlTool[] = [],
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
  // Automatic detection and a model-driven Voicemail Tool are alternative strategies. Both on one
  // call would let two detectors act independently, compounding false positives -- and either
  // could leave a message the other then talks over.
  if (voicemail.length > 0 && (snapshot.advanced.voicemailDetection ?? "off") !== "off") {
    issues.push("voicemail_strategy_conflict");
  }
  for (const tool of [...reusable, ...voicemail, ...control]) {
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
    /** Published in-call control Tools (end call, keypad tones, transfer). */
    control?: readonly ResolvedControlTool[];
    client: RuntimeHttpToolClient;
    context?: { callId: string; sessionId: string };
    variableBag?: RuntimeVariableBag;
    /** Persists an accepted async execution. Absent, an async Tool refuses rather than running synchronously. */
    asyncExecutions?: AsyncToolAcceptor;
    /** Waits between retries. Injected so a test can drive a retry schedule without real time passing. */
    sleep?: (ms: number) => Promise<void>;
  },
): RuntimeToolSet {
  if (runtimeToolSetIssues(snapshot, http?.tools, http?.voicemail, http?.control).length > 0) {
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

  const controlByName = new Map<string, ResolvedControlTool>();
  for (const resolved of http?.control ?? []) {
    controlByName.set(resolved.name, resolved);
    definitions.push({
      name: resolved.name,
      description: resolved.description.trim() || describe(resolved.control.kind),
      parameters: resolved.control.kind === "dtmf"
        ? DTMF_ARGUMENTS
        : resolved.control.kind === "transferCall" ? transferArguments(resolved.control.destinations)
          : resolved.control.kind === "sms" ? smsArguments(resolved.control) : NO_ARGUMENTS,
    });
  }

  return {
    definitions,
    variableBag,
    speechPolicy(name: string): SpeechPolicy | undefined {
      const control = controlByName.get(name);
      if (control) return CONTROL_SPEECH_POLICIES[control.control.kind];
      // A reusable HTTP Tool returns external data, and the words beside it may claim what that
      // data decides.
      if (httpByName.has(name)) return "after-result";
      // A mailbox is recording: only the configured message may reach it.
      if (voicemailByName.has(name)) return "exclusive";
      const tool = byName.get(name);
      return tool ? INLINE_TOOL_SPEECH_POLICIES[tool.type] : undefined;
    },
    lifecycle(call: RuntimeToolCall, language: string): ToolLifecyclePlan | null {
      const control = controlByName.get(call.name);
      if (control) {
        return planToolLifecycle(control.messages, {
          arguments: call.arguments, variables: variableBag.snapshot(), language, async: false, defaultFiller: false,
        });
      }
      const remote = httpByName.get(call.name);
      if (!remote) return null;
      return planToolLifecycle(remote.messages, {
        arguments: call.arguments,
        variables: variableBag.snapshot(),
        language,
        async: remote.async,
      });
    },
    rejection(call: RuntimeToolCall, context: ConditionContext): RuntimeToolOutcome | null {
      const remote = httpByName.get(call.name);
      const plan = remote
        ? remote.rejectionPlan
        : voicemailByName.get(call.name)?.rejectionPlan ?? controlByName.get(call.name)?.rejectionPlan;
      if (!plan || plan.mode !== "on-condition") return null;
      // Decided on a call that could otherwise run: arguments that miss the published schema, or a static
      // field that cannot resolve, are reported by `execute` as the model's or the configuration's error.
      if (remote && typeof prepareToolArguments(remote, call.arguments, variableBag) === "string") return null;
      if (!evaluateConditions(plan.conditions, plan.operator, context)) return null;
      const line = renderTemplate(plan.message, variableBag.snapshot()).trim();
      return {
        output: TOOL_CALL_REJECTED_OUTPUT,
        isError: true,
        rejected: true,
        // The authored line is the Tool's own configuration, so it plays in the trusted lane.
        ...(line ? { spokenLine: { text: line, asSystemHint: false, endCallAfterSpoken: false } } : {}),
      };
    },
    async execute(call: RuntimeToolCall, invocation?: ToolInvocationContext): Promise<RuntimeToolOutcome> {
      const remote = httpByName.get(call.name);
      if (remote && http) {
        return executeHttpTool(remote, call, http.client, variableBag, oauthTokens, http.context, invocation, http.asyncExecutions, http.sleep);
      }
      const mailbox = voicemailByName.get(call.name);
      if (mailbox) return executeVoicemailTool(mailbox, variableBag, snapshot.advanced.voicemailMessage ?? "");
      const control = controlByName.get(call.name);
      if (control?.control.kind === "endCall") return { output: "The call is ending.", endsCall: true };
      if (control?.control.kind === "dtmf") return prepareDtmf(call.arguments);
      if (control?.control.kind === "sms") {
        const args = smsArgumentsOf(call.arguments);
        if (args === null) return { output: "The text request was not valid JSON; nothing was sent.", isError: true };
        const body = control.control.messageTemplate !== null
          ? renderTemplate(control.control.messageTemplate, variableBag.snapshot()).trim()
          : args.message;
        if (body === null) return { output: "The message must be text of 1-1600 characters; nothing was sent.", isError: true };
        if (body === "" || body.length > 1600) return { output: "The message is empty or longer than 1600 characters; nothing was sent.", isError: true };
        // A preset recipient overrides the model, as on Vapi and Retell; otherwise the model's, else the caller.
        const to = control.control.recipientTemplate !== null
          ? renderTemplate(control.control.recipientTemplate, variableBag.snapshot()).replace(/[\s().-]/g, "")
          : args.to;
        if (to !== null && !/^\+[1-9][0-9]{6,14}$/.test(to)) {
          return { output: "The recipient must be a phone number in E.164 form, such as +14155551234; nothing was sent.", isError: true };
        }
        return {
          output: "",
          sms: { body, to, fromNumber: control.control.fromNumber, toolId: control.toolId, toolVersionId: control.versionId, toolCallId: call.callId },
        };
      }
      if (control?.control.kind === "transferCall") {
        const prepared = prepareTransfer(call.arguments, control.control.destinations);
        return prepared.transfer
          ? { ...prepared, transfer: { ...prepared.transfer, toolId: control.toolId, toolVersionId: control.versionId } }
          : prepared;
      }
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

/** What the model's words beside a control Tool may do. Ending the call is safe to speak over. */
const CONTROL_SPEECH_POLICIES: Record<ResolvedControlTool["control"]["kind"], SpeechPolicy> = {
  endCall: "safe-preamble",
  // The words beside a keypad press may promise what the menu does next; they wait for the result.
  dtmf: "after-result",
  // "I'll put you through to sales" is false if the transfer fails: the model answers the result.
  transferCall: "after-result",
  // "I've texted you the link" is false if the text was refused: the model answers the result.
  sms: "after-result",
};

/**
 * What the model supplies: the text unless the Tool fixes it, and the recipient unless the Tool
 * presets one (then the preset wins, and the model is not asked).
 */
function smsArguments(control: { recipientTemplate: string | null; messageTemplate: string | null }) {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  if (control.messageTemplate === null) {
    properties.message = {
      type: "string", minLength: 1, maxLength: 1600,
      description: "The text message to send. Plain text, at most 1600 characters.",
    };
    required.push("message");
  }
  if (control.recipientTemplate === null) {
    properties.to = {
      type: "string", pattern: "^\\+[1-9][0-9]{6,14}$",
      description: "The phone number to text, in E.164 form such as +14155551234. Omit it to text the person on this call.",
    };
  }
  return { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

/** The model's `message` (null when not a string) and `to` (null when omitted); null overall for bad JSON. */
function smsArgumentsOf(rawArguments: string): { message: string | null; to: string | null } | null {
  try {
    const parsed = JSON.parse(rawArguments || "{}") as { message?: unknown; to?: unknown };
    const to = typeof parsed.to === "string" && parsed.to.trim() !== "" ? parsed.to.replace(/[\s().-]/g, "") : null;
    return { message: typeof parsed.message === "string" ? parsed.message.trim() : null, to };
  } catch {
    return null;
  }
}

/** The model chooses a destination by its target; with one destination it need not choose. */
function transferArguments(destinations: readonly ResolvedTransferDestination[]) {
  const described = destinations
    .map((destination) => `${destination.target}${destination.description ? ` -- ${destination.description}` : ""}`)
    .join("; ");
  return {
    type: "object",
    properties: {
      destination: {
        type: "string",
        enum: destinations.map((destination) => destination.target),
        description: `Where to transfer the caller. One of: ${described}.`,
      },
    },
    required: destinations.length > 1 ? ["destination"] : [],
    additionalProperties: false,
  };
}

/** The destination the model chose, validated against the published list. Nothing is dialled here. */
function prepareTransfer(rawArguments: string, destinations: readonly ResolvedTransferDestination[]): RuntimeToolOutcome {
  let chosen: unknown;
  try {
    chosen = (JSON.parse(rawArguments || "{}") as { destination?: unknown }).destination;
  } catch {
    return { output: "The transfer request was not valid JSON; the call was not transferred.", isError: true };
  }
  if (chosen === undefined && destinations.length === 1) {
    return { output: "", transfer: { destination: destinations[0]!, toolId: "", toolVersionId: "" } };
  }
  const destination = destinations.find((candidate) => candidate.target === chosen);
  if (!destination) {
    return {
      output: `That is not one of this tool's destinations; the call was not transferred. Choose one of: ${destinations.map((d) => d.target).join(", ")}.`,
      isError: true,
    };
  }
  return { output: "", transfer: { destination, toolId: "", toolVersionId: "" } };
}

/** Digits a keypad can send, and `w` for a half-second pause. */
export const DTMF_PATTERN = /^[0-9*#A-Dw]{1,32}$/;

const DTMF_ARGUMENTS = {
  type: "object",
  properties: {
    digits: {
      type: "string",
      pattern: "^[0-9*#A-Dw]{1,32}$",
      description: "The keys to press, in order: 0-9, *, #, A-D. Use w for a half-second pause, e.g. \"1w2\". At most 32.",
    },
  },
  required: ["digits"],
  additionalProperties: false,
} as const;

/** Validates the model's keypad request. Nothing is sent here; the session sends it. */
function prepareDtmf(rawArguments: string): RuntimeToolOutcome {
  let digits: unknown;
  try {
    digits = (JSON.parse(rawArguments || "{}") as { digits?: unknown }).digits;
  } catch {
    return { output: "The keypad request was not valid JSON; nothing was pressed.", isError: true };
  }
  if (typeof digits !== "string" || !DTMF_PATTERN.test(digits)) {
    return {
      output: "Keys must be 1-32 of 0-9, *, #, A-D, with w for a half-second pause; nothing was pressed.",
      isError: true,
    };
  }
  if (!/[^w]/.test(digits)) return { output: "Only pauses were requested; nothing was pressed.", isError: true };
  return { output: "", dtmf: { digits } };
}

function describe(type: string): string {
  if (type === "endCall") return "End the call once the conversation is complete.";
  if (type === "dtmf") return "Press keys on the phone keypad, for example to navigate an automated phone menu.";
  if (type === "transferCall") return "Transfer the caller to a person or team when they ask for one or the conversation needs one.";
  if (type === "sms") return "Send a text message, when the caller asks for one or the conversation needs one.";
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
  return {
    output: "Voicemail message left. The call is ending.",
    endsCall: true,
    voicemail: { message, ...(tool.beepDetection ? { awaitRecordingCue: true } : {}) },
  };
}

/**
 * Runs one reusable HTTP Tool and turns the response into something the model can use.
 *
 * The result is deliberately plain text: it goes straight into a model context, so it carries
 * the status and body and nothing else -- never the URL, never the request headers, which hold
 * the customer's secrets.
 *
 * An async Tool is not run here at all: it is accepted durably and the model is acknowledged
 * (`acceptAsyncTool`).
 */
async function executeHttpTool(
  tool: ResolvedRuntimeTool,
  call: RuntimeToolCall,
  client: RuntimeHttpToolClient,
  variables: RuntimeVariableBag,
  oauthTokens: Map<string, { value: string; expiresAt: number }>,
  context?: { callId: string; sessionId: string },
  invocation?: ToolInvocationContext,
  asyncExecutions?: AsyncToolAcceptor,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<RuntimeToolOutcome> {
  const prepared = prepareToolArguments(tool, call.arguments, variables);
  if (prepared === "invalid_arguments") {
    return { output: `The ${call.name} tool arguments did not satisfy its published schema.`, isError: true };
  }
  if (prepared === "invalid_static_field") {
    return { output: `The ${call.name} tool configuration could not resolve a static field.`, isError: true };
  }
  if (tool.async) return acceptAsyncTool(tool, call, prepared, asyncExecutions, context, invocation);

  // The caller waits in silence: every attempt and every delay between them fit inside the Tool's own
  // timeout, and a retry that could not finish in the time left is not started.
  const budgetEndsAt = Date.now() + tool.timeoutMs;
  let retries = 0;
  let sent: ToolRequestSent;
  for (;;) {
    sent = await sendToolRequest(tool, {
      toolName: call.name,
      toolCallId: call.callId,
      arguments: prepared,
      client,
      oauthTokens,
      callId: context?.callId,
      context: invocationOrClosed(context, invocation),
      timeoutMs: Math.max(1, budgetEndsAt - Date.now()),
    });
    const failure = attemptFailure(sent);
    if (!failure) break;
    const decision = nextRetry({ policy: tool.retryPolicy, retriesSoFar: retries, failure, remainingMs: budgetEndsAt - Date.now() });
    if (!decision.retry) break;
    await sleep(decision.delayMs);
    retries += 1;
  }
  if (sent.kind === "refused") return { output: sent.output, isError: true };
  const { result } = sent;
  if (result.outcome === "error") {
    // The model hears that the tool failed and can say so, rather than the call dropping.
    return { output: `The ${call.name} tool could not be reached: ${result.reason}`, isError: true };
  }
  if (sent.decoded) return envelopeOutcome(tool, call, sent.decoded, variables);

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
 * The model's arguments, checked against the published schema, with the Tool's server-owned static
 * fields applied LAST so the model cannot override them.
 */
export function prepareToolArguments(
  tool: ResolvedRuntimeTool,
  rawArguments: string,
  variables: RuntimeVariableBag,
): Record<string, unknown> | "invalid_arguments" | "invalid_static_field" {
  const args = parseArguments(rawArguments);
  if (args === INVALID_VALUE || !modelArgumentsMatchSchema(args, tool.parameters)) return "invalid_arguments";
  for (const field of tool.staticFields) {
    const rendered = resolveStaticField(field, variables);
    if (rendered === INVALID_VALUE) return "invalid_static_field";
    args[field.key] = rendered;
  }
  return args;
}

/** Without a session context nothing conversational is shared: an unknown compliance mode never permits disclosure. */
function invocationOrClosed(
  context: { callId: string; sessionId: string } | undefined,
  invocation: ToolInvocationContext | undefined,
): ToolInvocationContext {
  return invocation ?? {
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
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * What one attempt's failure proves, for the retry decision -- or null when there is nothing to retry.
 *
 * A refused request (it could not be encrypted, framed or authenticated) is configuration, and
 * resending it changes nothing. A transport failure is `not_sent` only when the client proved the
 * request never reached the server; anything else may have acted. A response is a retry candidate by
 * its status alone; which statuses retry is the policy's decision.
 */
export function attemptFailure(sent: ToolRequestSent): AttemptFailure | null {
  if (sent.kind === "refused") return null;
  const { result } = sent;
  if (result.outcome === "error") return result.notSent ? { kind: "not_sent" } : { kind: "unknown" };
  if (result.statusCode >= 200 && result.statusCode < 300) return null;
  return { kind: "status", statusCode: result.statusCode };
}

export type ToolRequestSent =
  | { kind: "refused"; output: string }
  | { kind: "sent"; result: RuntimeHttpToolResult; decoded?: DecodedToolResult };

/**
 * Frames, authenticates and sends one Tool request.
 *
 * Shared by a live synchronous call and the async tool-execution worker, so both use the same pinned
 * transport, request-field encryption, credentials, idempotency key, signing and limits. A direct
 * Tool sends its arguments; an envelope Tool always POSTs the envelope. Returns what the transport
 * returned and, for an envelope, how the response decoded -- the caller decides what that means.
 */
export async function sendToolRequest(
  tool: ResolvedRuntimeTool,
  input: {
    toolName: string;
    toolCallId: string;
    arguments: Record<string, unknown>;
    client: RuntimeHttpToolClient;
    oauthTokens: Map<string, { value: string; expiresAt: number }>;
    /** The Call this request belongs to; part of the idempotency key. */
    callId: string | undefined;
    context: ToolInvocationContext;
    /** Envelope context sections already decided, e.g. at an async execution's acceptance. */
    sections?: SharedSections;
    timeoutMs?: number;
    maxTimeoutMs?: number;
  },
): Promise<ToolRequestSent> {
  const encrypted = encryptConfiguredPaths(input.arguments, tool);
  if (encrypted === INVALID_VALUE) {
    return { kind: "refused", output: `The ${input.toolName} tool could not encrypt its configured request fields.` };
  }

  const protocol = tool.protocol;
  const url = new URL(tool.url);
  const method = protocol === "direct" ? tool.method : "POST";
  let body: string | undefined;
  if (protocol !== "direct") {
    const encoded = encodeToolCallEnvelope({
      protocol,
      toolCallId: input.toolCallId,
      arguments: encrypted,
      tool: {
        toolId: tool.toolId,
        versionId: tool.versionId,
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        strict: tool.parameters.additionalProperties === false,
      },
      shared: tool.sharedContext,
      context: input.context,
      now: new Date(),
      maxBytes: MAX_TOOL_REQUEST_BYTES,
      ...(input.sections ? { sections: input.sections } : {}),
    });
    if (encoded === null) {
      return { kind: "refused", output: `The ${input.toolName} tool request exceeds the size limit even without shared context.` };
    }
    body = encoded;
  } else if (BODY_METHODS.has(tool.method)) {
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
    .update(`${input.callId ?? "call"}:\0${tool.versionId}:\0${input.toolCallId}`)
    .digest("hex")}`;
  const authFailure = await applyAuthentication(
    tool,
    { method, path: `${url.pathname}${url.search}`, body: body ?? "" },
    headers,
    input.client,
    input.oauthTokens,
  );
  if (authFailure) {
    return { kind: "refused", output: `The ${input.toolName} tool could not authenticate its request: ${authFailure}` };
  }
  if (tool.signingSecret && body !== undefined) {
    // The inherited Runtime Server's own signing secret, over the exact bytes that leave, so the
    // server verifies a tool call the way it verifies anything else Acalys sends it.
    const timestamp = Math.floor(Date.now() / 1_000).toString();
    const signature = createHmac("sha256", tool.signingSecret).update(`${timestamp}.${body}`).digest("hex");
    headers[RUNTIME_SERVER_SIGNATURE_HEADER] = `t=${timestamp},v1=${signature}`;
  }

  const result = await input.client.send({
    url: url.toString(),
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    timeoutMs: input.timeoutMs ?? tool.timeoutMs,
    ...(input.maxTimeoutMs !== undefined ? { maxTimeoutMs: input.maxTimeoutMs } : {}),
    requireStaticEgress: tool.requireStaticEgress,
  });
  if (protocol === "direct" || result.outcome === "error") return { kind: "sent", result };
  return {
    kind: "sent",
    result,
    decoded: decodeToolCallResponse({
      protocol,
      toolCallId: input.toolCallId,
      statusCode: result.statusCode,
      body: result.body,
      truncated: result.truncated,
    }),
  };
}

/** A synchronous envelope Tool's answer, read from the response by this call's id. */
function envelopeOutcome(
  tool: ResolvedRuntimeTool,
  call: RuntimeToolCall,
  decoded: DecodedToolResult,
  variables: RuntimeVariableBag,
): RuntimeToolOutcome {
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

/**
 * Accepts an async Tool call durably and acknowledges the model (owner decisions, 15 September 2026).
 *
 * Nothing is sent from the live session. The execution is persisted first -- with the arguments and
 * only the context sections policy allows NOW -- and the tool-execution worker dispatches it whether
 * or not this Call is still live. Without a durable acceptor the Tool refuses instead of running
 * synchronously: a caller must never be made to wait on a Tool configured not to be waited on, and
 * an acknowledgement must never be given for work nothing will carry out.
 */
async function acceptAsyncTool(
  tool: ResolvedRuntimeTool,
  call: RuntimeToolCall,
  args: Record<string, unknown>,
  acceptor: AsyncToolAcceptor | undefined,
  context: { callId: string; sessionId: string } | undefined,
  invocation: ToolInvocationContext | undefined,
): Promise<RuntimeToolOutcome> {
  if (!acceptor) {
    return {
      output: `The ${call.name} tool runs in the background, and background execution is unavailable here, so it was not started.`,
      isError: true,
    };
  }
  const closed = invocationOrClosed(context, invocation);
  const accepted = await acceptor.accept({
    toolId: tool.toolId,
    toolVersionId: tool.versionId,
    toolName: tool.name,
    toolCallId: call.callId,
    timeoutSeconds: Math.ceil(tool.timeoutMs / 1_000),
    request: {
      version: 1,
      arguments: args,
      // Decided now, under the opt-ins and organization policy in force at acceptance. A direct
      // request shares no context at all.
      sections: tool.protocol === "direct" ? {} : sharedSections(tool.sharedContext, closed),
      identity: { callType: closed.callType, assistant: { ...closed.assistant } },
    },
  });
  if (!accepted.ok) {
    return { output: `The ${call.name} tool could not be started: ${accepted.reason}`, isError: true };
  }
  return { output: asyncToolAcknowledgement(call.name), accepted: true };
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
/**
 * The model's arguments against the published schema, at every level (P4): type including integer,
 * required, enum, nested properties, array items, additionalProperties and a bounded pattern.
 */
function modelArgumentsMatchSchema(args: Record<string, unknown>, schema: Record<string, unknown>): boolean {
  if (schema.type !== "object") return false;
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return false;
  return valueMatchesParameterSchema(args, schema);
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
  // An expression sees only the variables extracted from this response, never aliases or call state.
  const extracted = new Map(pending);
  for (const alias of tool.aliases) {
    if (alias.expression) {
      const rendered = renderAliasExpression(alias.expression, extracted);
      if (!rendered.ok) return `alias "${alias.to}" ${rendered.reason}`;
      pending.set(alias.to, rendered.value);
      continue;
    }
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
