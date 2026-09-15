import type { SharedSections } from "./tool-call-codecs.js";

/**
 * Durable async Function Tool execution (owner decisions, 15 September 2026).
 *
 * Once Acalys tells the model an async action was accepted, ending the Call cannot revoke that
 * acceptance. The live session persists the intent and acknowledges the model; the
 * tool-execution worker dispatches it, within the Tool's budget, whether or not the Call is still
 * live. The result is recorded in the Call log and never enters the conversation.
 *
 * Pure: the budget, the acknowledgement and the outcome classification. Persistence, dispatch and
 * logging live in the services that use this.
 */

/** An async Tool waits at most this long, measured from acceptance. Enforced by the database too. */
export const MAX_ASYNC_TOOL_CALL_SECONDS = 300;

export const ASYNC_TOOL_EXECUTION_STATES = ["accepted", "dispatching", "succeeded", "failed", "timed_out"] as const;
export type AsyncToolExecutionState = (typeof ASYNC_TOOL_EXECUTION_STATES)[number];
export type TerminalAsyncToolExecutionState = Extract<AsyncToolExecutionState, "succeeded" | "failed" | "timed_out">;

/** A closed vocabulary, mirrored by `tool_executions_outcome_code_chk`. Never raw provider text. */
export const ASYNC_TOOL_OUTCOME_CODES = [
  "delivered",
  "http_status",
  "unreachable",
  "tool_reported_error",
  "invalid_response",
  "deadline_exceeded",
  "destination_unresolvable",
  "request_unreadable",
  "executor_lost",
] as const;
export type AsyncToolOutcomeCode = (typeof ASYNC_TOOL_OUTCOME_CODES)[number];

export type AsyncToolOutcome = {
  state: TerminalAsyncToolExecutionState;
  code: AsyncToolOutcomeCode;
  statusCode?: number;
  responseBytes?: number;
};

/** When an execution accepted at `acceptedAt` must be finished by. */
export function asyncToolDeadline(acceptedAt: Date, timeoutSeconds: number): Date {
  const bounded = Math.min(Math.max(Math.floor(timeoutSeconds), 1), MAX_ASYNC_TOOL_CALL_SECONDS);
  return new Date(acceptedAt.getTime() + bounded * 1_000);
}

/** How much of the budget is left for the one dispatch, or zero when it is already spent. */
export function remainingBudgetMs(deadline: Date, now: Date): number {
  return Math.max(0, deadline.getTime() - now.getTime());
}

/**
 * What the model is told the moment an async Tool is accepted.
 *
 * It says the action is under way and that no result will follow, so the model neither waits for
 * one nor invents one.
 */
export function asyncToolAcknowledgement(toolName: string): string {
  return `The ${toolName} tool was started. It runs in the background, and its result will not be reported in this conversation.`;
}

/**
 * The terminal outcome of one dispatch.
 *
 * `transport` is what the pinned client returned; `envelope` is how a tool-call envelope response
 * decoded, when the Tool used one. A direct Tool succeeds on any 2xx; an envelope Tool succeeds
 * only when its server returned a result for this call.
 */
export function classifyAsyncDispatch(input: {
  transport:
    | { outcome: "ok"; statusCode: number; bodyBytes: number }
    | { outcome: "error"; timedOut: boolean };
  envelope?: { kind: "result" } | { kind: "error" } | { kind: "invalid" };
}): AsyncToolOutcome {
  const { transport } = input;
  if (transport.outcome === "error") {
    return transport.timedOut
      ? { state: "timed_out", code: "deadline_exceeded" }
      : { state: "failed", code: "unreachable" };
  }
  const measured = { statusCode: transport.statusCode, responseBytes: transport.bodyBytes };
  if (transport.statusCode < 200 || transport.statusCode >= 300) {
    return { state: "failed", code: "http_status", ...measured };
  }
  if (!input.envelope || input.envelope.kind === "result") {
    return { state: "succeeded", code: "delivered", ...measured };
  }
  return input.envelope.kind === "error"
    ? { state: "failed", code: "tool_reported_error", ...measured }
    : { state: "failed", code: "invalid_response", ...measured };
}

/**
 * What an accepted execution stores, encrypted, until it finishes.
 *
 * Deliberately configuration-free: no URL, header, credential or secret. The destination and its
 * authentication are resolved again at dispatch. `sections` are the envelope context sections the
 * Tool's opt-ins and organization policy allowed AT ACCEPTANCE, and `identity` is the non-sensitive
 * execution identity an envelope always carries.
 */
export type AsyncToolRequest = {
  version: 1;
  arguments: Record<string, unknown>;
  sections: SharedSections;
  identity: {
    callType: string | null;
    assistant: { id: string | null; name: string; versionId: string | null };
  };
};

export type AsyncToolAcceptance = {
  toolId: string;
  toolVersionId: string;
  toolName: string;
  /** The model's own call id: the execution's identity within the Call. */
  toolCallId: string;
  /** The Tool's budget; the deadline is acceptance plus this, never beyond 300 seconds. */
  timeoutSeconds: number;
  request: AsyncToolRequest;
};

/**
 * Persists an accepted execution before the model is told. `ok: false` carries a short, safe
 * reason the model hears; nothing was accepted and nothing will run.
 */
export type AsyncToolAcceptor = {
  accept(input: AsyncToolAcceptance): Promise<{ ok: true; executionId: string } | { ok: false; reason: string }>;
};
