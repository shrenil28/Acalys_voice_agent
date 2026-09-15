import { createHash } from "node:crypto";
import type { ToolCallProtocol } from "./tool-call-codecs.js";

/**
 * Where a Function Tool's tool-call envelope is delivered (owner decisions, 15 September 2026).
 *
 * The canonical precedence is:
 *
 *     Tool Server  ->  Assistant Runtime Server  ->  Call Phone Number Server  ->  refusal
 *
 * - A Tool with its own Server URL always uses it.
 * - An inherited destination is used only when it has explicitly subscribed to tool calls:
 *   nothing arrives at a server that did not opt in.
 * - Routing is decided once, at admission, and frozen onto the Call as a destination kind and a
 *   hash of the URL -- never the URL itself, and never anything secret. The worker revalidates
 *   the destination and resolves its own credential, headers and signing secret before any
 *   request leaves; a destination whose URL no longer hashes to the frozen value is refused
 *   rather than sent the current secrets at a URL they were not configured for.
 *
 * A `direct` Tool, and every non-Function Tool, calls its own request URL as it always has and
 * is not routed.
 */

/** The Runtime Server message a destination subscribes to in order to receive tool calls. */
export const TOOL_CALLS_RUNTIME_MESSAGE = "runtime.tool.calls.requested" as const;

/**
 * A synchronous Tool's caller waits in silence, so its call is capped here whatever timeout an
 * inherited destination allows (owner decision: 60 seconds; longer only for async execution).
 */
export const MAX_SYNCHRONOUS_TOOL_CALL_SECONDS = 60;

/**
 * Carries `t=<unix seconds>,v1=<HMAC-SHA256 of "<t>.<body>">` under the Assistant Runtime Server's
 * own signing secret, when one is set. Reserved: a configured header may not use this name.
 */
export const RUNTIME_SERVER_SIGNATURE_HEADER = "x-acalys-runtime-signature";

export const TOOL_CALL_DESTINATIONS =["tool", "assistant_runtime_server", "phone_number_server"] as const;
export type ToolCallDestination = (typeof TOOL_CALL_DESTINATIONS)[number];

/** Frozen onto a Call's Tool entry at admission. Contains no executable configuration. */
export type ToolCallRoute = { destination: ToolCallDestination; urlHash: string };

/** The non-secret shape of an inherited destination, as admission and the worker read it. */
export type ToolCallRouteServer = { url: string; messages: readonly string[] };

export function destinationUrlHash(url: string): string {
  return createHash("sha256").update(url.trim(), "utf8").digest("hex");
}

/** Whether a Tool's calls travel in an envelope and therefore need a routed destination. */
export function usesToolCallEnvelope(apiType: string, protocol: ToolCallProtocol | undefined): boolean {
  return apiType === "function" && (protocol ?? "direct") !== "direct";
}

function subscribed(server: ToolCallRouteServer | null): server is ToolCallRouteServer {
  return server !== null && server.url.trim() !== "" && server.messages.includes(TOOL_CALLS_RUNTIME_MESSAGE);
}

/**
 * The destination one Tool's envelope is delivered to, or null when nothing can receive it.
 *
 * Returns null for a Tool that is not routed at all; callers ask `usesToolCallEnvelope` first
 * to tell "not routed" apart from "routed nowhere", which is a refusal.
 */
export function routeToolCall(input: {
  apiType: string;
  protocol: ToolCallProtocol | undefined;
  toolServerUrl: string;
  assistantRuntimeServer: ToolCallRouteServer | null;
  phoneNumberServer: ToolCallRouteServer | null;
}): ToolCallRoute | null {
  if (!usesToolCallEnvelope(input.apiType, input.protocol)) return null;
  if (input.toolServerUrl.trim() !== "") {
    return { destination: "tool", urlHash: destinationUrlHash(input.toolServerUrl) };
  }
  if (subscribed(input.assistantRuntimeServer)) {
    return { destination: "assistant_runtime_server", urlHash: destinationUrlHash(input.assistantRuntimeServer.url) };
  }
  if (subscribed(input.phoneNumberServer)) {
    return { destination: "phone_number_server", urlHash: destinationUrlHash(input.phoneNumberServer.url) };
  }
  return null;
}
