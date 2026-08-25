/**
 * The canonical registry of Acalys **runtime messages** -- the messages the future voice
 * runtime sends outbound to an Assistant's configured Runtime Server during a live Call.
 *
 * THIS IS NOT THE PLATFORM EVENT CATALOG. Acalys has two outbound systems and they must
 * never be collapsed:
 *
 *   common/events/event-catalog.ts   platform events   control-plane domain lifecycle
 *   |                                                  ("assistant.updated", "call.queued")
 *   |                                                  routed by CURRENT Assistant/org config
 *   |
 *   common/runtime/(this file)       runtime messages  live-call runtime truth
 *                                                      ("call status changed mid-call")
 *                                                      routed by the RESOLVED IMMUTABLE
 *                                                      Assistant version's Runtime Server
 *
 * A platform event says something about a *resource*. A runtime message says something
 * about a *call in flight*. They have different destinations, different lifetimes,
 * different subscription models and different replay semantics. Sharing low-level outbound
 * HTTP and SSRF primitives is fine; sharing business semantics is not.
 *
 * ## Naming
 *
 * Acalys uses one consistent shape for every entry: `domain.subject.event`, lowercase,
 * dot-separated. The external reference platform this catalog achieves parity with mixes
 * three incompatible conventions in a single array (`status-update`, `assistant.speechStarted`,
 * `call.endpointing.request`), which makes its list unparseable and its additions
 * unpredictable. Acalys does not inherit that. `wireCompatType` carries the external
 * identifier so a compatibility layer can speak the other dialect on the wire without the
 * inconsistency reaching the Acalys domain model, the database, or the dashboard.
 *
 * ## Response contract
 *
 * The reference platform puts notification-only messages and messages whose HTTP response
 * body materially steers the live call into one undifferentiated `string[]`. Those have
 * completely different execution semantics: a notification may be retried and its response
 * discarded, while a request/response message blocks call progress and its body must be
 * parsed and validated. Acalys makes that a first-class typed property so the future
 * runtime sender cannot treat them alike by accident.
 *
 * ## Availability
 *
 * `dependsOn` records the Acalys subsystem that must exist before a message can ever be
 * emitted. NOTHING in this catalog is deliverable today -- the voice runtime does not exist
 * yet -- and no part of Acalys may fabricate these from control-plane activity. This field
 * exists so the dashboard can tell the truth about what a subscription will and will not do
 * rather than implying an inactive capability is live.
 *
 * Runtime message types become public contract once customers can subscribe to them. Do not
 * rename or delete an entry -- mark it `deprecated` and keep serving it.
 */

/** Grouping for the dashboard. The UI must read this, never parse the type string. */
export type RuntimeMessageCategory =
  | "call_lifecycle"
  | "conversation"
  | "speech"
  | "tooling"
  | "routing"
  | "telephony"
  | "session";

/**
 * Whether the Runtime Server's HTTP response body steers the live call.
 *
 * "notification"      fire-and-forget; the response body is ignored; safe to retry.
 * "request_response"  the runtime BLOCKS on the reply and consumes its body. These carry a
 *                     latency budget, cannot be blindly retried, and need response-schema
 *                     validation before the value reaches call control.
 */
export type RuntimeMessageResponseContract = "notification" | "request_response";

/**
 * The Acalys subsystem that must exist before this message can be emitted from real
 * runtime truth. Recorded per message so an unavailable capability is never silently
 * presented as working.
 */
export type RuntimeMessageDependency =
  | "voice_runtime"
  | "telephony"
  | "tool_runtime"
  | "knowledge_base"
  | "chat_sessions";

export type RuntimeMessageDefinition = {
  /** Stable Acalys wire identifier. Public contract. */
  readonly type: string;
  /**
   * The external-compatibility identifier for the equivalent message on the reference
   * platform, for a future compatibility serializer. Never used as the Acalys storage key,
   * never shown as the primary name in the dashboard. `null` where Acalys defines a message
   * with no external equivalent.
   */
  readonly wireCompatType: string | null;
  readonly category: RuntimeMessageCategory;
  readonly label: string;
  readonly description: string;
  readonly responseContract: RuntimeMessageResponseContract;
  /** Subscribed for a newly created Assistant. Kept deliberately small. */
  readonly defaultEnabled: boolean;
  readonly dependsOn: RuntimeMessageDependency;
  readonly deprecated?: { readonly since: string; readonly replacedBy?: string };
};

export const RUNTIME_MESSAGES = [
  /* ---------------------------------------------------------------- call lifecycle */
  {
    type: "runtime.call.session.started",
    wireCompatType: "assistant.started",
    category: "call_lifecycle",
    label: "Call started",
    description: "The Assistant has been attached to a Call and the runtime session is live.",
    responseContract: "notification",
    defaultEnabled: true,
    dependsOn: "voice_runtime",
  },
  {
    type: "runtime.call.status.updated",
    wireCompatType: "status-update",
    category: "call_lifecycle",
    label: "Call status changed",
    description: "The Call moved to a new runtime status, such as ringing, in progress or ended.",
    responseContract: "notification",
    defaultEnabled: true,
    dependsOn: "voice_runtime",
  },
  {
    type: "runtime.call.ended.report",
    wireCompatType: "end-of-call-report",
    category: "call_lifecycle",
    label: "End-of-call report",
    description: "The final Call record, including outcome, transcript and recording references.",
    responseContract: "notification",
    defaultEnabled: true,
    dependsOn: "voice_runtime",
  },
  {
    type: "runtime.call.progress.stalled",
    wireCompatType: "hang",
    category: "call_lifecycle",
    label: "Call stalled",
    description: "The runtime detected an abnormal delay in producing the next response.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "voice_runtime",
  },

  /* ------------------------------------------------------------------ conversation */
  {
    type: "runtime.conversation.history.updated",
    wireCompatType: "conversation-update",
    category: "conversation",
    label: "Conversation updated",
    description: "A turn was committed to the Call's conversation history.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "voice_runtime",
  },
  {
    type: "runtime.conversation.transcript.updated",
    wireCompatType: "transcript",
    category: "conversation",
    label: "Transcript updated",
    description: "A partial or final speech transcription became available.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "voice_runtime",
  },
  {
    type: "runtime.conversation.model.output",
    wireCompatType: "model-output",
    category: "conversation",
    label: "Model output",
    description: "The language model produced a token or a tool-call instruction.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "voice_runtime",
  },

  /* ------------------------------------------------------------------------ speech */
  {
    type: "runtime.speech.status.updated",
    wireCompatType: "speech-update",
    category: "speech",
    label: "Speech status changed",
    description: "The Assistant or the caller started or stopped speaking.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "voice_runtime",
  },
  {
    type: "runtime.speech.assistant.started",
    wireCompatType: "assistant.speechStarted",
    category: "speech",
    label: "Assistant speech started",
    description: "The Assistant began speaking, with real-time timing detail.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "voice_runtime",
  },
  {
    type: "runtime.speech.user.interrupted",
    wireCompatType: "user-interrupted",
    category: "speech",
    label: "Caller interrupted",
    description: "The caller spoke over the Assistant and cut off its turn.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "voice_runtime",
  },
  {
    type: "runtime.speech.language.detected",
    wireCompatType: "language-change-detected",
    category: "speech",
    label: "Language changed",
    description: "The transcriber switched to a different detected language.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "voice_runtime",
  },
  {
    type: "runtime.speech.voice.input.received",
    wireCompatType: "voice-input",
    category: "speech",
    label: "Custom voice input",
    description: "Input arrived from a custom voice provider integration.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "voice_runtime",
  },

  /* ----------------------------------------------------------------------- tooling */
  {
    type: "runtime.tool.calls.requested",
    wireCompatType: "tool-calls",
    category: "tooling",
    label: "Tool call requested",
    description: "The Assistant invoked a Tool and the runtime is waiting for its result.",
    responseContract: "request_response",
    defaultEnabled: false,
    dependsOn: "tool_runtime",
  },
  {
    type: "runtime.tool.knowledge_base.requested",
    wireCompatType: "knowledge-base-request",
    category: "tooling",
    label: "Knowledge base lookup",
    description: "The runtime is requesting documents from a custom knowledge base.",
    responseContract: "request_response",
    defaultEnabled: false,
    dependsOn: "knowledge_base",
  },

  /* ----------------------------------------------------------------------- routing */
  {
    type: "runtime.routing.assistant.requested",
    wireCompatType: "assistant-request",
    category: "routing",
    label: "Assistant selection requested",
    description: "An inbound Call needs the server to choose which Assistant should answer.",
    responseContract: "request_response",
    defaultEnabled: false,
    dependsOn: "telephony",
  },
  {
    type: "runtime.routing.transfer.destination.requested",
    wireCompatType: "transfer-destination-request",
    category: "routing",
    label: "Transfer destination requested",
    description: "A transfer was triggered without a pre-configured destination.",
    responseContract: "request_response",
    defaultEnabled: false,
    dependsOn: "telephony",
  },
  {
    type: "runtime.routing.endpointing.timeout.requested",
    wireCompatType: "call.endpointing.request",
    category: "routing",
    label: "Endpointing timeout requested",
    description: "The runtime is asking the server how long to wait before ending the caller's turn.",
    responseContract: "request_response",
    defaultEnabled: false,
    dependsOn: "voice_runtime",
  },
  {
    type: "runtime.routing.voice.synthesis.requested",
    wireCompatType: "voice-request",
    category: "routing",
    label: "Custom voice synthesis requested",
    description: "The runtime is requesting synthesized audio from a custom voice server.",
    responseContract: "request_response",
    defaultEnabled: false,
    dependsOn: "voice_runtime",
  },

  /* --------------------------------------------------------------------- telephony */
  {
    type: "runtime.telephony.transfer.completed",
    wireCompatType: "transfer-update",
    category: "telephony",
    label: "Transfer completed",
    description: "A transfer to another destination took place.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "telephony",
  },
  {
    type: "runtime.telephony.control.delegated",
    wireCompatType: "phone-call-control",
    category: "telephony",
    label: "Call control delegated",
    description: "Hangup or forwarding control was handed to the server.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "telephony",
  },

  /* ----------------------------------------------------------------------- session */
  {
    type: "runtime.session.created",
    wireCompatType: "session.created",
    category: "session",
    label: "Session created",
    description: "A runtime session was created.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "chat_sessions",
  },
  {
    type: "runtime.session.updated",
    wireCompatType: "session.updated",
    category: "session",
    label: "Session updated",
    description: "A runtime session was modified.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "chat_sessions",
  },
  {
    type: "runtime.session.deleted",
    wireCompatType: "session.deleted",
    category: "session",
    label: "Session deleted",
    description: "A runtime session was deleted.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "chat_sessions",
  },
  {
    type: "runtime.session.chat.created",
    wireCompatType: "chat.created",
    category: "session",
    label: "Chat created",
    description: "A chat was created against a runtime session.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "chat_sessions",
  },
  {
    type: "runtime.session.chat.deleted",
    wireCompatType: "chat.deleted",
    category: "session",
    label: "Chat deleted",
    description: "A chat was deleted from a runtime session.",
    responseContract: "notification",
    defaultEnabled: false,
    dependsOn: "chat_sessions",
  },
] as const satisfies readonly RuntimeMessageDefinition[];

/** Union of every registered Acalys runtime message type. */
export type RuntimeMessageType = (typeof RUNTIME_MESSAGES)[number]["type"];

/**
 * Types whose HTTP response steers the live call. Extracted at compile time so the future
 * runtime sender can require a response handler for exactly these and nothing else.
 */
export type RequestResponseRuntimeMessageType = Extract<
  (typeof RUNTIME_MESSAGES)[number],
  { responseContract: "request_response" }
>["type"];

const BY_TYPE: ReadonlyMap<string, RuntimeMessageDefinition> = new Map(
  RUNTIME_MESSAGES.map((message) => [message.type, message]),
);

/** Every registered type, in catalog order. Catalog order is the dashboard's display order. */
export const RUNTIME_MESSAGE_TYPES: readonly RuntimeMessageType[] = RUNTIME_MESSAGES.map(
  (message) => message.type,
);

/**
 * The subscription a newly created Assistant starts with.
 *
 * Deliberately narrow. A broad default would commit every new Assistant to shipping
 * transcripts and model output to a third-party endpoint the moment the runtime goes live,
 * which is a privacy decision that must be opted into rather than inherited.
 */
export const DEFAULT_RUNTIME_MESSAGE_TYPES: readonly RuntimeMessageType[] = RUNTIME_MESSAGES
  .filter((message) => message.defaultEnabled)
  .map((message) => message.type);

export function isRuntimeMessageType(value: string): value is RuntimeMessageType {
  return BY_TYPE.has(value);
}

export function runtimeMessageDefinition(type: RuntimeMessageType): RuntimeMessageDefinition {
  const found = BY_TYPE.get(type);
  // Unreachable for a RuntimeMessageType; guards a non-TypeScript caller reaching this.
  if (!found) throw new Error(`Unregistered runtime message type: ${type}`);
  return found;
}

export function isRequestResponseRuntimeMessage(type: RuntimeMessageType): boolean {
  return runtimeMessageDefinition(type).responseContract === "request_response";
}

/**
 * Normalize a stored/submitted selection into catalog order with duplicates removed.
 *
 * Catalog order rather than input order so that a stored selection has ONE canonical
 * representation. Version snapshots are hashed and diffed, so `["a","b"]` and `["b","a"]`
 * must not read as different configurations.
 */
export function normalizeRuntimeMessageSelection(
  types: readonly RuntimeMessageType[],
): RuntimeMessageType[] {
  const wanted = new Set<string>(types);
  return RUNTIME_MESSAGE_TYPES.filter((type) => wanted.has(type));
}
