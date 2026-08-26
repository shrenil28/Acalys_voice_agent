/**
 * Where a handoff sends control.
 *
 * Tagged by kind rather than being a single "target assistant" field, because the
 * control plane accepts three genuinely different destinations and an editor that
 * modelled only the first would silently DROP the other two on the next save --
 * the classic way a round-trip destroys configuration the user never touched.
 *
 * Members are addressed by NAME, not by Assistant id: a transient member has no
 * saved Assistant to point at, so an id-based reference could not reach it.
 */
export type SquadDestinationBase = {
  id: string;
  /** What the routing model matches on. */
  condition: string;
  /** Spoken before the transfer lands. */
  message: string;
};

export type SquadDestination =
  | (SquadDestinationBase & { kind: "member"; toMemberName: string })
  | (SquadDestinationBase & { kind: "dynamic"; server: Record<string, unknown> })
  | (SquadDestinationBase & { kind: "squad"; toSquadId: string; entryMemberName: string });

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
  /** `request-response-delayed` only: how long to wait before speaking. */
  timingMilliseconds?: number;
};

/** The named handoff tool a member exposes, e.g. `handoff_to_assistant`. */
export type SquadHandoffTool = {
  id: string;
  name: string;
  /** Spoken when the runtime returns no result of its own. */
  defaultResultMessage: string;
  messages: HandoffMessageSection[];
  destinations: SquadDestination[];
  /**
   * Plans this editor does not yet expose a UI for.
   *
   * Carried verbatim rather than omitted: a save sends the whole graph, so a field the
   * editor forgot to hold would be erased on the next save of an unrelated change --
   * configuration destroyed by an edit that never mentioned it.
   */
  rejectionPlan: Record<string, unknown>;
  contextEngineeringPlan: Record<string, unknown>;
  variableExtractionPlan: Record<string, unknown>;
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
  /** Empty for a transient member, which has no saved Assistant to reference. */
  assistantId: string;
  /** An inline Assistant definition, carried through unchanged when present. */
  transientAssistant?: Record<string, unknown>;
  /** Denormalised so list rows render without a lookup into the assistants store. */
  assistantName: string;
  /**
   * How handoffs address this member. Unique within the Squad, and distinct from
   * the Assistant's name because two members may reference Assistants that happen
   * to share one -- "New Assistant" three times over is the ordinary case.
   */
  memberName: string;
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
  /**
   * The member a Call starts at, named rather than positional. Relying on
   * `members[0]` made the entry point depend on array order, so reordering the
   * canvas silently moved where every call began.
   */
  entryMemberName: string;
  /** Server revision, sent back as If-Match so a save cannot clobber another editor. */
  revision?: string;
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
    rejectionPlan: {},
    contextEngineeringPlan: {},
    variableExtractionPlan: {},
  };
}

export function newHandoffMessageVariant(): HandoffMessageVariant {
  return { id: crypto.randomUUID(), mode: "default", content: "", blocking: false };
}


/** A member destination as drawn on the canvas, so every call site agrees on the shape. */
export function newMemberDestination(toMemberName: string): SquadDestination {
  return { id: crypto.randomUUID(), kind: "member", toMemberName, condition: "", message: "" };
}

/**
 * A member name that is free within `taken`.
 *
 * Handoffs address members by name and the control plane requires those names to be
 * unique per Squad, so adding a second Assistant called "New Assistant" has to resolve
 * to something addressable rather than being rejected on save.
 */
export function uniqueMemberName(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const trimmed = base.trim() || "member";
  if (!used.has(trimmed)) return trimmed;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${trimmed} ${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}
