/**
 * How much of the conversation moves with the caller.
 *
 * A handoff is not a new call -- the caller must not have to repeat themselves -- but carrying
 * the whole transcript into every member defeats the other half of a Squad, which is that each
 * member gets a small context it can be good at.
 */
export const CONTEXT_HISTORY_MODES = [
  { value: "full", label: "All" },
  { value: "last-n", label: "Last N Messages" },
  { value: "user-assistant", label: "User & Assistant Messages" },
  { value: "previous-assistant", label: "Previous Assistant Messages" },
  { value: "none", label: "None" },
] as const;

/**
 * Condensing the prior conversation instead of replaying it.
 *
 * Not offered in the picker by default, and deliberately so -- it is the one mode that needs a
 * prompt written before it means anything. It is still listed when a destination already uses
 * it, because a mode the editor cannot display is a mode the next save silently rewrites.
 */
export const SUMMARY_HISTORY_MODE = { value: "summary", label: "Summary" } as const;

export type ContextHistoryMode =
  | (typeof CONTEXT_HISTORY_MODES)[number]["value"]
  | typeof SUMMARY_HISTORY_MODE.value;

export type SquadContextPlan = {
  historyMode: ContextHistoryMode;
  /** `last-n` only. */
  lastMessageCount?: number;
  /** `summary` only. */
  summaryPrompt?: string;
  includePreviousSystemPrompt: boolean;
  variableMode: "all" | "none" | "selected";
  /** `selected` only. */
  selectedVariables?: string[];
};

export const DEFAULT_CONTEXT_PLAN: SquadContextPlan = {
  historyMode: "full",
  includePreviousSystemPrompt: false,
  variableMode: "all",
};

/** The types an extracted variable may take. Composite types carry children. */
export const EXTRACTION_TYPES = [
  { value: "string", label: "String", dot: "bg-blue-400" },
  { value: "number", label: "Number", dot: "bg-emerald-400" },
  { value: "integer", label: "Integer", dot: "bg-emerald-400" },
  { value: "boolean", label: "Boolean", dot: "bg-fuchsia-400" },
  { value: "object", label: "Object", dot: "bg-orange-400" },
  { value: "array", label: "Array", dot: "bg-red-400" },
] as const;

export type ExtractionType = (typeof EXTRACTION_TYPES)[number]["value"];

/**
 * One value the handoff should pull out of the conversation.
 *
 * Recursive, because a caller who reads out an address or lists three order numbers produces
 * one value with structure. `fields` are an object's named properties; `items` are the shapes
 * an array element may take -- alternatives, not positions, so one entry means "every element
 * looks like this".
 */
export type ExtractionField = {
  id: string;
  /** A key for a property, a label for an array item -- which is decided by where it sits. */
  name: string;
  type: ExtractionType;
  description: string;
  required: boolean;
  children: ExtractionField[];
};

export function newExtractionField(): ExtractionField {
  return { id: crypto.randomUUID(), name: "", type: "string", description: "", required: false, children: [] };
}

export type SquadDestinationBase = {
  id: string;
  /**
   * What this destination states for itself, layered over the handoff tool's plans.
   *
   * `null` is NOT an empty plan. Null inherits the tool's -- which is what every handoff
   * configured before these existed means -- while an empty plan is a decision to carry no
   * history or extract nothing. Collapsing the two would rewrite configuration on save.
   */
  contextPlan: SquadContextPlan | null;
  extraction: ExtractionField[] | null;
  /** What the routing model matches on, and what the editor labels "Description". */
  condition: string;
  /** Spoken before the transfer lands. */
  message: string;
  /** Destination-specific static overrides. Liquid strings in variableValues stay literal. */
  assistantOverrides: Record<string, unknown>;
};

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
export type SquadDestination =
  | (SquadDestinationBase & { kind: "member"; toMemberName: string })
  | (SquadDestinationBase & { kind: "dynamic"; server: Record<string, unknown>; parameters: Record<string, unknown> })
  | (SquadDestinationBase & { kind: "squad"; toSquadId: string; entryMemberName: string; squadOverrides: Record<string, unknown> })
  /**
   * A Squad defined inline, with no saved identity.
   *
   * The editor has no builder for one, but the control plane accepts it and the runtime
   * executes it, so it is modelled here to survive a round trip. Without this arm the mapping
   * fell through to `member` and a load-then-save rewrote the destination into a member with
   * no name -- which the API then rejected, making the whole Squad unsavable.
   */
  | (SquadDestinationBase & {
      kind: "transient-squad";
      squad: Record<string, unknown>;
      entryMemberName: string;
      squadOverrides: Record<string, unknown>;
    });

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
  parameters: Record<string, unknown>;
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
  variableAliases: Array<{ name: string; expression: string }>;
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
    parameters: { type: "object", properties: {}, additionalProperties: false },
    defaultResultMessage: "",
    messages: [],
    destinations: [],
    rejectionPlan: {},
    contextEngineeringPlan: {},
    variableExtractionPlan: {},
    variableAliases: [],
  };
}

export function newHandoffMessageVariant(): HandoffMessageVariant {
  return { id: crypto.randomUUID(), mode: "default", content: "", blocking: false };
}


/** A member destination as drawn on the canvas, so every call site agrees on the shape. */
export function newMemberDestination(toMemberName: string): SquadDestination {
  return {
    id: crypto.randomUUID(),
    kind: "member",
    toMemberName,
    // Null, not an empty plan: a wire the user just drew has stated nothing, so it inherits
    // whatever the tool already does rather than silently narrowing it to nothing.
    contextPlan: null,
    extraction: null,
    condition: "",
    message: "",
    assistantOverrides: {},
  };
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
