/**
 * A handoff edge from one squad member to another. The condition is what the
 * routing model matches on; the message is spoken before the transfer lands.
 */
export type SquadDestination = {
  id: string;
  toAssistantId: string;
  condition: string;
  message: string;
};

/**
 * When a handoff tool speaks, relative to the transfer it is performing.
 *
 * These are phases of one tool call rather than free-form labels: a tool has at
 * most one section per phase, which is why the editor's add button names the
 * next phase that is still missing instead of offering all four every time.
 */
export const HANDOFF_MESSAGE_TYPES = [
  "request-start",
  "request-complete",
  "request-failed",
  "request-response-delayed",
] as const;

export type HandoffMessageType = (typeof HANDOFF_MESSAGE_TYPES)[number];

export const HANDOFF_MESSAGE_LABELS: Record<HandoffMessageType, string> = {
  "request-start": "Request Start",
  "request-complete": "Request Complete",
  "request-failed": "Request Failed",
  "request-response-delayed": "Request Response Delayed",
};

/**
 * One phrasing of a phase message.
 *
 * `mode` is three-way on purpose. "none" is not the same as an empty custom
 * string: empty custom means the author has not written the line yet, while
 * "none" means they decided nothing should be spoken. Collapsing them would
 * silently turn an unfinished message into a deliberate silence.
 */
export type HandoffMessageVariant = {
  id: string;
  mode: "default" | "none" | "custom";
  content: string;
  /**
   * Hold the transfer until the line has finished being spoken. Only meaningful
   * on `request-start`, since the later phases have nothing left to block.
   */
  blocking: boolean;
};

export type HandoffMessageSection = {
  id: string;
  type: HandoffMessageType;
  variants: HandoffMessageVariant[];
};

/** The named handoff tool a member exposes, e.g. `handoff_to_assistant`. */
export type SquadHandoffTool = {
  id: string;
  name: string;
  /** Spoken when the runtime returns no result of its own. */
  defaultResultMessage: string;
  messages: HandoffMessageSection[];
  destinations: SquadDestination[];
};

/**
 * Per-member overrides layered over the saved Assistant.
 *
 * Every field is optional and an absent field inherits. This is why the values
 * are stored as `undefined`-able rather than pre-filled from the Assistant: a
 * copy taken at add-time would freeze the Assistant's settings into the Squad
 * and stop tracking later edits to the Assistant itself.
 */
export type SquadMemberModelOverride = {
  provider?: string;
  model?: string;
  firstMessage?: string;
  prompt?: string;
  temperature?: number;
  maxTokens?: string;
  thinkingTokenBudget?: string;
};

export type SquadMemberVoiceOverride = {
  provider?: string;
  version?: string;
  voiceId?: string;
  speed?: number;
};

export type SquadMemberTranscriberOverride = {
  provider?: string;
  language?: string;
  model?: string;
  confidenceThreshold?: number;
  useNumerals?: boolean;
  keyterms?: string;
};

export type SquadMemberOverrides = {
  name?: string;
  description?: string;
  model?: SquadMemberModelOverride;
  voice?: SquadMemberVoiceOverride;
  transcriber?: SquadMemberTranscriberOverride;
};

export type SquadMember = {
  id: string;
  assistantId: string;
  /** Denormalised so list rows render without a lookup into the assistants store. */
  assistantName: string;
  description: string;
  overrides: SquadMemberOverrides;
  handoffTools: SquadHandoffTool[];
  /** Canvas position, persisted so the graph reopens as the user arranged it. */
  position: { x: number; y: number };
};

/** Model/voice/transcriber settings applied to every member of the squad. */
export type SquadOverrides = {
  model: {
    provider: string;
    model: string;
    temperature: number;
    maxTokens: string;
  };
  voice: {
    provider: string;
    voiceId: string;
  };
  transcriber: {
    provider: string;
    model: string;
    language: string;
  };
};

export type SquadVariable = {
  id: string;
  name: string;
  value: string;
};

export type AcalysSquad = {
  id: string;
  name: string;
  members: SquadMember[];
  overrides: SquadOverrides;
  variables: SquadVariable[];
  createdAt: string;
  updatedAt: string;
};

export const DEFAULT_SQUAD_OVERRIDES: SquadOverrides = {
  model: { provider: "openai", model: "", temperature: 1, maxTokens: "" },
  voice: { provider: "acalys", voiceId: "" },
  transcriber: { provider: "deepgram", model: "", language: "en-US" },
};

/** A handoff tool as created, so every call site agrees on the starting shape. */
export function newHandoffTool(name = "handoff_to_assistant"): SquadHandoffTool {
  return {
    id: crypto.randomUUID(),
    name,
    defaultResultMessage: "",
    messages: [],
    destinations: [],
  };
}

export function newHandoffMessageVariant(): HandoffMessageVariant {
  return { id: crypto.randomUUID(), mode: "default", content: "", blocking: false };
}
