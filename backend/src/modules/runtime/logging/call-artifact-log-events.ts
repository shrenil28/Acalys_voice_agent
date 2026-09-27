import { sanitizeDiagnosticMessage } from "../../../common/security/diagnostics.js";

/**
 * The customer Call log taxonomy.
 *
 * Every event here corresponds to a boundary the runtime ACTUALLY has. Nothing was invented
 * for a subsystem that does not exist: there is no queue-depth event because there is no
 * queue, and no provider-status event on tool execution because the tool boundary returns
 * `{ output, isError, endsCall }` and genuinely does not surface an upstream status code.
 *
 * PostgreSQL holds the same list as a CHECK constraint, and a contract test compares the two.
 * That is what makes "only deliberately constructed events reach the customer artifact" an
 * invariant rather than a convention.
 */
export const CALL_ARTIFACT_LOG_EVENT_TYPES = [
  "call.runtime.started",
  "call.runtime.finished",
  "conversation.user.committed",
  "conversation.assistant.committed",
  "conversation.tool_result.committed",
  "conversation.system.committed",
  "model.request.started",
  "model.request.completed",
  "model.request.failed",
  "tool.execution.started",
  "tool.execution.completed",
  "tool.execution.failed",
  // An async Tool: accepted by the live session, then finished by the tool-execution worker.
  "tool.execution.accepted",
  "tool.execution.timed_out",
  // A reusable Tool call its rejection plan refused: nothing was sent, accepted or left. Not a failure.
  "tool.execution.rejected",
  "handoff.started",
  "handoff.completed",
  "handoff.rejected",
  "handoff.failed",
  "handoff.extraction.completed",
  "handoff.extraction.failed",
  "transcriber.replaced",
  "voice.synthesis.completed",
  "voice.synthesis.failed",
  "runtime.adapter.failed",
  // Automatic voicemail detection on an outbound Call: the verdict, and what became of the message.
  "voicemail.detection.concluded",
  "voicemail.audio.failed",
  "voicemail.delivery.completed",
  "voicemail.delivery.failed",
  // A DTMF Tool pressing keys on the caller's leg.
  "dtmf.sent",
  "dtmf.failed",
  // A transferCall Tool handing the caller to a destination.
  "transfer.started",
  "transfer.completed",
  "transfer.failed",
] as const;

export type CallArtifactLogEventType = (typeof CALL_ARTIFACT_LOG_EVENT_TYPES)[number];

export const CALL_ARTIFACT_LOG_SCHEMA_VERSION = 1;

/**
 * The execution attempt reserved for events recorded outside any live execution of the Call -- an
 * async Tool finishing after the caller hung up. Live executions use 1-1000 (claim refuses beyond),
 * so a detached writer can never collide with a session's in-memory sequence, and its events order
 * after every live attempt. Migration 0092 widens the database check to admit it.
 */
export const DETACHED_LOG_EXECUTION_ATTEMPT = 1001;

export type CallArtifactLogOutcome = "success" | "failed" | "rejected" | "aborted" | "skipped";

/**
 * One structured event, as the runtime hands it over.
 *
 * `payload` is metadata about what happened -- counts, sizes, names, durations. It is not a
 * place for what was said. A customer needs a log to answer "what did the system do and how
 * long did it take"; "what did the caller say" is the transcript's question, under the
 * transcript's own separate policy.
 */
export type CallArtifactLogEvent = {
  readonly type: CallArtifactLogEventType;
  /**
   * The stable identity of the runtime operation, plus its phase. Derived from something the
   * runtime already owns -- a model tool-call id, a message commit ordinal, a handoff
   * generation -- never from the payload or the clock.
   */
  readonly logicalKey: string;
  readonly outcome?: CallArtifactLogOutcome;
  /** Normalized and low-cardinality. Never raw provider text. */
  readonly errorCode?: string;
  readonly durationMs?: number;
  readonly payload?: Record<string, unknown>;
  /** Which member was active when this happened. Null on a plain Assistant Call. */
  readonly memberName: string | null;
  /** The published version behind that member. Null for a transient, never-published member. */
  readonly assistantVersionId: string | null;
  /** Milliseconds from session start, on the Call's one monotonic timeline. */
  readonly msFromStart: number;
};

/**
 * The per-event-type payload allowlist.
 *
 * Belt and braces with the typed constructors below: the constructors make it hard to pass
 * something unsafe, and this makes it impossible. A key that is not named here is dropped, so
 * widening what a log records is a deliberate edit to this table and nothing else.
 *
 * Note what is absent from every entry: prompts, messages, arguments, results, headers, URLs,
 * bodies, and anything else that could carry a caller's words or a customer's credential.
 */
const PAYLOAD_ALLOWLIST: Readonly<Record<CallArtifactLogEventType, readonly string[]>> = {
  "call.runtime.started": ["memberName", "squad"],
  "call.runtime.finished": ["reason", "messageCount", "handoffCount"],
  "conversation.user.committed": ["ordinal", "characterCount"],
  "conversation.assistant.committed": ["ordinal", "characterCount", "toolCallCount"],
  "conversation.tool_result.committed": ["ordinal", "characterCount", "isError"],
  "conversation.system.committed": ["ordinal", "characterCount"],
  "model.request.started": ["turn", "iteration", "model", "provider", "messageCount", "toolCount"],
  "model.request.completed": ["turn", "iteration", "model", "provider", "characterCount", "toolCallCount"],
  "model.request.failed": ["turn", "iteration", "model", "provider"],
  "tool.execution.started": ["toolName"],
  "tool.execution.completed": ["toolName", "characterCount", "endsCall"],
  "tool.execution.failed": ["toolName"],
  // Sizes and status only. The async result itself is never recorded, like every other result.
  "tool.execution.accepted": ["toolName"],
  "tool.execution.timed_out": ["toolName"],
  // Which Tool, never which condition matched: the plan is the customer's policy.
  "tool.execution.rejected": ["toolName"],
  "handoff.started": ["toolName", "fromMember"],
  "handoff.completed": ["toolName", "fromMember", "toMember", "enteredSquad", "handoffNumber"],
  "handoff.rejected": ["toolName", "fromMember", "decision"],
  "handoff.failed": ["toolName", "fromMember"],
  "handoff.extraction.completed": ["fieldCount", "extractedCount"],
  "handoff.extraction.failed": ["fieldCount"],
  "transcriber.replaced": ["fromMember", "toMember", "model", "language"],
  "voice.synthesis.completed": [
    "frameCount", "characterCount", "segmentCount", "cacheHits", "voiceProvider", "fallbackDepth",
  ],
  "voice.synthesis.failed": ["characterCount"],
  "runtime.adapter.failed": ["adapter"],
  // The verdict's kind and closed-vocabulary reason; never the words or audio that led to it.
  "voicemail.detection.concluded": ["answerKind", "reason", "beepObserved", "classifications"],
  // What the fallback was. The URL is the customer's and stays out of the log.
  "voicemail.audio.failed": ["fallback"],
  "voicemail.delivery.completed": ["source", "cue"],
  "voicemail.delivery.failed": ["source"],
  // How many keys, never which: keypad input is where PINs and card numbers go.
  "dtmf.sent": ["digitCount"],
  "dtmf.failed": ["digitCount"],
  // How the transfer ran, never where it went.
  "transfer.started": ["mode", "verb", "destinationKind"],
  "transfer.completed": ["mode", "verb", "destinationKind", "outcome"],
  "transfer.failed": ["mode", "verb", "destinationKind", "sipStatusCode"],
};

const MAX_STRING_LENGTH = 256;
const MAX_PAYLOAD_BYTES = 4_096;
const ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Reduce a proposed payload to what this event type is allowed to record.
 *
 * Unknown keys are dropped rather than rejected: an event that carries one extra field is
 * still a useful event, and refusing it would turn a logging mistake into a gap in the
 * customer's timeline. What must never happen is the field being persisted.
 */
export function sanitizeLogPayload(
  type: CallArtifactLogEventType,
  payload: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const allowed = PAYLOAD_ALLOWLIST[type] ?? [];
  const safe: Record<string, unknown> = {};
  for (const key of allowed) {
    const value = payload?.[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "number") {
      if (Number.isFinite(value)) safe[key] = value;
      continue;
    }
    if (typeof value === "boolean") {
      safe[key] = value;
      continue;
    }
    if (typeof value === "string") {
      // Even an allowlisted string goes through redaction. A tool NAME is customer-authored,
      // and a customer who names a tool after a token would otherwise put it in the log.
      safe[key] = sanitizeDiagnosticMessage(value, { fallback: "", limit: MAX_STRING_LENGTH });
      continue;
    }
    // Objects and arrays are never persisted. That is the rule that keeps a raw request,
    // response or header collection from being smuggled through as "structured metadata".
  }
  if (JSON.stringify(safe).length > MAX_PAYLOAD_BYTES) return {};
  return safe;
}

/**
 * Normalize an error into a stable code.
 *
 * A raw `Error` message can carry an upstream body, a URL with a query string, or a header. A
 * customer-visible artifact gets a code from a closed vocabulary instead; the operational side
 * keeps the detail under its own separate policy.
 */
export function normalizeLogErrorCode(code: string | undefined, fallback = "runtime_error"): string {
  const raw = (code ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  /**
   * Only separator punctuation is rewritten. Anything else -- whitespace, a slash, a colon, a
   * query string -- means the caller passed a SENTENCE rather than a code, and the fallback is
   * used instead.
   *
   * The earlier version replaced every unsafe run with an underscore, which quietly turned
   * "upstream 502 at https://psp.internal/charge?key=abcd1234" into a perfectly well-formed
   * code that still contained the key. Mangling is not redaction.
   */
  const candidate = raw.replace(/[.-]/g, "_");
  return ERROR_CODE_PATTERN.test(candidate) ? candidate : fallback;
}

/**
 * Reduce a runtime identifier to something safe to use as a logical event key.
 *
 * A model-supplied tool-call id is a foreign string that reaches a database CHECK constraint.
 * Normalizing it here means a strange one produces an ugly key rather than a rejected event or
 * an injected value. Shared by the live session and detached writers, so one Tool call has one key.
 */
export function sanitizeLogicalKeyPart(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9._-]+/g, "_").slice(0, 64);
  return cleaned || "unknown";
}

export function isCallArtifactLogEventType(value: string): value is CallArtifactLogEventType {
  return (CALL_ARTIFACT_LOG_EVENT_TYPES as readonly string[]).includes(value);
}
