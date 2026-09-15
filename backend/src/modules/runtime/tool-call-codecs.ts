import type { TOOL_CALL_PROTOCOLS } from "../tools/tool.schemas.js";

/**
 * Tool-call envelope codecs for Function Tools (owner decisions, 15 September 2026).
 *
 * Internally every invocation is one canonical Acalys tool call and one tool result. A Function Tool
 * chooses how that call travels:
 * - `direct` keeps its existing path in `executeHttpTool` and never reaches this module;
 * - `tool-call-envelope` is the native Acalys envelope;
 * - `compatible-tool-call-envelope` is the external-compatible envelope, following that published
 *   schema exactly and inventing nothing it does not define.
 *
 * Pure: encoding builds a request body from the call and a least-privilege context, and decoding turns
 * a server response into the canonical result. Transport, credentials, SSRF controls, idempotency,
 * encryption and lifecycle speech stay in the one runtime path every protocol shares.
 */

export type ToolCallProtocol = (typeof TOOL_CALL_PROTOCOLS)[number];

export type SharedToolContext = {
  readonly customer: boolean;
  readonly phoneNumber: boolean;
  readonly conversation: boolean;
  readonly variables: boolean;
};

export const NO_SHARED_CONTEXT: SharedToolContext = { customer: false, phoneNumber: false, conversation: false, variables: false };

/** What the session knows about the call when a Tool runs. Frozen or live; never a secret. */
export type ToolInvocationContext = {
  readonly callId: string;
  readonly callType: string | null;
  readonly assistant: { readonly id: string | null; readonly name: string; readonly versionId: string | null };
  /** The organization's compliance mode, frozen at claim. Absent is treated as not permitting disclosure. */
  readonly complianceMode: "off" | "hipaa" | undefined;
  /** The active Assistant's privacy mode. */
  readonly privacyMode: boolean;
  readonly customer: Record<string, unknown> | null;
  readonly phoneNumber: Record<string, unknown> | null;
  readonly conversation: ReadonlyArray<{ readonly role: string; readonly content: string }>;
  readonly variables: Record<string, unknown>;
};

/** The Tool as the envelope describes it to the server. */
export type EnvelopeTool = {
  readonly toolId: string;
  readonly versionId: string;
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly strict: boolean;
};

/** A line the server asked to be spoken for this call, in place of the configured lifecycle line. */
export type ServerSpokenLine = {
  readonly text: string;
  /** A hint for the model rather than a line for the caller. */
  readonly asSystemHint: boolean;
  readonly endCallAfterSpoken: boolean;
};

export type DecodedToolResult =
  | { readonly kind: "result"; readonly output: string; readonly payload: unknown; readonly spokenLine?: ServerSpokenLine }
  | { readonly kind: "error"; readonly output: string; readonly spokenLine?: ServerSpokenLine }
  | { readonly kind: "invalid"; readonly reason: string };

/** Hard limits on every context section (owner decision: bounded, allowlisted). */
export const ENVELOPE_LIMITS = {
  customerBytes: 4 * 1024,
  phoneNumberBytes: 2 * 1024,
  conversationMessages: 50,
  conversationMessageChars: 2_000,
  conversationBytes: 64 * 1024,
  variablesBytes: 16 * 1024,
  spokenLineChars: 4_000,
  resultChars: 32_000,
} as const;

/** Only these customer and phone-number fields ever leave, and only when opted in and allowed. */
const CUSTOMER_FIELDS = ["name", "number", "email", "extension"] as const;
const PHONE_NUMBER_FIELDS = ["id", "number", "name"] as const;
/** Signalling namespaces the call variables carry; each is governed by its own section, never shared as a variable. */
const PROTECTED_VARIABLE_ROOTS = new Set(["call", "assistant", "customer", "phoneNumber", "transport"]);

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

function pick(source: Record<string, unknown> | null, fields: readonly string[]): Record<string, unknown> | null {
  if (!source) return null;
  const picked: Record<string, unknown> = {};
  for (const field of fields) {
    const value = source[field];
    if (typeof value === "string" || typeof value === "number") picked[field] = value;
  }
  return Object.keys(picked).length > 0 ? picked : null;
}

/** Whether organization policy lets a conversational section leave at all. */
function disclosureAllowed(context: ToolInvocationContext): boolean {
  return context.complianceMode === "off" && !context.privacyMode;
}

/** The conversational sections this call may share, each within its own limit. */
export function sharedSections(shared: SharedToolContext, context: ToolInvocationContext): {
  customer?: Record<string, unknown>;
  phoneNumber?: Record<string, unknown>;
  conversation?: { messages: Array<{ role: string; content: string }>; truncated: boolean };
  variables?: Record<string, unknown>;
} {
  if (!disclosureAllowed(context)) return {};
  const sections: ReturnType<typeof sharedSections> = {};
  if (shared.customer) {
    const customer = pick(context.customer, CUSTOMER_FIELDS);
    if (customer && bytes(customer) <= ENVELOPE_LIMITS.customerBytes) sections.customer = customer;
  }
  if (shared.phoneNumber) {
    const phoneNumber = pick(context.phoneNumber, PHONE_NUMBER_FIELDS);
    if (phoneNumber && bytes(phoneNumber) <= ENVELOPE_LIMITS.phoneNumberBytes) sections.phoneNumber = phoneNumber;
  }
  if (shared.conversation) {
    const recent = context.conversation
      .filter((message) => message.role === "user" || message.role === "assistant")
      .slice(-ENVELOPE_LIMITS.conversationMessages)
      .map((message) => ({ role: message.role, content: message.content.slice(0, ENVELOPE_LIMITS.conversationMessageChars) }));
    let truncated = recent.length < context.conversation.filter((message) => message.role === "user" || message.role === "assistant").length;
    // Oldest messages go first until the section fits.
    while (recent.length > 0 && bytes(recent) > ENVELOPE_LIMITS.conversationBytes) {
      recent.shift();
      truncated = true;
    }
    sections.conversation = { messages: recent, truncated };
  }
  if (shared.variables) {
    const variables = Object.fromEntries(Object.entries(context.variables).filter(([root]) => !PROTECTED_VARIABLE_ROOTS.has(root)));
    if (bytes(variables) <= ENVELOPE_LIMITS.variablesBytes) sections.variables = variables;
  }
  return sections;
}

/** The conversational sections one call may share, as `sharedSections` computes them. */
export type SharedSections = ReturnType<typeof sharedSections>;

/** Builds the request body for one call. Throws only on a programming error; limits are applied, never exceeded. */
export function encodeToolCallEnvelope(input: {
  protocol: Exclude<ToolCallProtocol, "direct">;
  toolCallId: string;
  arguments: Record<string, unknown>;
  tool: EnvelopeTool;
  shared: SharedToolContext;
  context: ToolInvocationContext;
  now: Date;
  maxBytes: number;
  /**
   * Sections already decided for this call. An async execution passes the sections computed at
   * acceptance -- under the opt-ins and organization policy in force then -- so the worker sends
   * exactly what was allowed, without a live session to recompute them from.
   */
  sections?: SharedSections;
}): string | null {
  const sections = input.sections ?? sharedSections(input.shared, input.context);
  // If the whole envelope does not fit, conversational sections are shed before the call fails:
  // the tool call itself is never cut.
  const shedOrder: Array<keyof typeof sections> = ["conversation", "variables", "customer", "phoneNumber"];
  for (let shed = 0; shed <= shedOrder.length; shed += 1) {
    const kept = { ...sections };
    for (const key of shedOrder.slice(0, shed)) delete kept[key];
    const body = JSON.stringify(input.protocol === "tool-call-envelope" ? nativeEnvelope(input, kept) : compatibleEnvelope(input, kept));
    if (Buffer.byteLength(body, "utf8") <= input.maxBytes) return body;
  }
  return null;
}

function nativeEnvelope(input: Parameters<typeof encodeToolCallEnvelope>[0], sections: ReturnType<typeof sharedSections>) {
  return {
    type: "runtime.tool.calls.requested",
    version: 1,
    sentAt: input.now.toISOString(),
    toolCalls: [{ id: input.toolCallId, name: input.tool.name, arguments: input.arguments }],
    tool: {
      id: input.tool.toolId,
      versionId: input.tool.versionId,
      name: input.tool.name,
      description: input.tool.description,
      parameters: input.tool.parameters,
      strict: input.tool.strict,
    },
    call: { id: input.context.callId, type: input.context.callType, status: "in-progress" },
    assistant: { id: input.context.assistant.id, name: input.context.assistant.name, versionId: input.context.assistant.versionId },
    ...(sections.customer ? { customer: sections.customer } : {}),
    ...(sections.phoneNumber ? { phoneNumber: sections.phoneNumber } : {}),
    ...(sections.conversation ? { conversation: sections.conversation } : {}),
    ...(sections.variables ? { variables: sections.variables } : {}),
  };
}

/** The external-compatible shape: exactly the fields its published schema defines. */
function compatibleEnvelope(input: Parameters<typeof encodeToolCallEnvelope>[0], sections: ReturnType<typeof sharedSections>) {
  const toolCall = { id: input.toolCallId, type: "function", function: { name: input.tool.name, arguments: JSON.stringify(input.arguments) } };
  return {
    message: {
      type: "tool-calls",
      timestamp: input.now.getTime(),
      toolCallList: [toolCall],
      toolWithToolCallList: [{
        type: "function",
        function: {
          name: input.tool.name,
          description: input.tool.description,
          parameters: input.tool.parameters,
          strict: input.tool.strict,
        },
        messages: [],
        toolCall,
      }],
      call: { id: input.context.callId, type: input.context.callType, status: "in-progress" },
      assistant: { name: input.context.assistant.name },
      assistantVersion: input.context.assistant.versionId,
      ...(sections.customer ? { customer: sections.customer } : {}),
      ...(sections.phoneNumber ? { phoneNumber: sections.phoneNumber } : {}),
      ...(sections.conversation
        ? { artifact: { messages: sections.conversation.messages.map((message) => ({ role: message.role === "assistant" ? "bot" : "user", message: message.content })) } }
        : {}),
    },
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Turns a server response into the canonical result for one call.
 *
 * A non-2xx status, a body that is not JSON, or a response with no entry for this call is `invalid`:
 * a transport-level failure the model is told about, never a guessed result.
 */
export function decodeToolCallResponse(input: {
  protocol: Exclude<ToolCallProtocol, "direct">;
  toolCallId: string;
  statusCode: number;
  body: string;
  truncated: boolean;
}): DecodedToolResult {
  if (input.statusCode < 200 || input.statusCode >= 300) return { kind: "invalid", reason: `the server returned HTTP ${input.statusCode}` };
  if (input.truncated) return { kind: "invalid", reason: "the server response exceeded the size limit" };
  let payload: unknown;
  try {
    payload = JSON.parse(input.body);
  } catch {
    return { kind: "invalid", reason: "the server response is not JSON" };
  }
  if (!isObject(payload)) return { kind: "invalid", reason: "the server response is not a JSON object" };

  const results = Array.isArray(payload.results) ? payload.results : [];
  const entry = results.find((candidate) => isObject(candidate) && candidate.toolCallId === input.toolCallId);
  if (!isObject(entry)) {
    // A response-level error with no per-call entry is still an error for this call.
    if (typeof payload.error === "string" && payload.error.trim()) return { kind: "error", output: bounded(payload.error) };
    return { kind: "invalid", reason: "the server response has no result for this tool call" };
  }

  const spoken = input.protocol === "tool-call-envelope" ? nativeSpokenLine(entry.spoken) : compatibleSpokenLine(entry.message);
  if (typeof entry.error === "string" && entry.error.trim()) {
    return { kind: "error", output: bounded(entry.error), ...(spoken?.trigger === "request-failed" ? { spokenLine: spoken.line } : {}) };
  }
  if (entry.result === undefined) return { kind: "invalid", reason: "the server response has neither a result nor an error for this tool call" };
  const output = typeof entry.result === "string" ? entry.result : JSON.stringify(entry.result);
  return {
    kind: "result",
    output: bounded(output),
    payload: typeof entry.result === "string" ? parseMaybe(entry.result) : entry.result,
    ...(spoken?.trigger === "request-complete" ? { spokenLine: spoken.line } : {}),
  };
}

const bounded = (text: string) => text.slice(0, ENVELOPE_LIMITS.resultChars);

function parseMaybe(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function spokenText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim().slice(0, ENVELOPE_LIMITS.spokenLineChars);
  return text || null;
}

/** Native: `spoken: { text, kind: "complete" | "failed", role?, endCall? }`. */
function nativeSpokenLine(value: unknown): { trigger: "request-complete" | "request-failed"; line: ServerSpokenLine } | null {
  if (!isObject(value)) return null;
  const text = spokenText(value.text);
  const trigger = value.kind === "complete" ? "request-complete" : value.kind === "failed" ? "request-failed" : null;
  if (!text || !trigger) return null;
  const asSystemHint = value.role === "system";
  return { trigger, line: { text, asSystemHint, endCallAfterSpoken: !asSystemHint && value.endCall === true } };
}

/** Compatible: `message: { type: "request-complete" | "request-failed", content, role?, endCallAfterSpokenEnabled? }`. */
function compatibleSpokenLine(value: unknown): { trigger: "request-complete" | "request-failed"; line: ServerSpokenLine } | null {
  if (!isObject(value)) return null;
  const trigger = value.type === "request-complete" || value.type === "request-failed" ? value.type : null;
  const text = spokenText(value.content);
  if (!text || !trigger) return null;
  const asSystemHint = value.role === "system";
  return { trigger, line: { text, asSystemHint, endCallAfterSpoken: !asSystemHint && value.endCallAfterSpokenEnabled === true } };
}
