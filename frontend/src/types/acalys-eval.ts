/**
 * Evaluations — scripted conversations replayed against an assistant or squad,
 * where the assistant's turns are either mocked or graded.
 *
 * `EvalDraft` is exactly what the editor page collects, so it hands its result
 * straight to the store.
 */

export type EvalTurnRole = "user" | "assistant" | "tool";

export const TURN_ROLE_LABEL: Record<EvalTurnRole, string> = {
  user: "USER",
  assistant: "ASSISTANT",
  tool: "TOOL RESPONSE",
};

/** How a graded assistant turn is checked against the real reply. */
export const EVAL_APPROACHES = ["Exact", "Regex", "LLM-as-a-judge"] as const;

export type EvalApproach = (typeof EVAL_APPROACHES)[number];

export const APPROACH_HINT: Record<EvalApproach, string> = {
  Exact: "Assistant response must match this text exactly (case-insensitive)",
  Regex: "Assistant response must match this regular expression",
  "LLM-as-a-judge": "The evaluator model decides whether the response satisfies this description",
};

export type EvalToolArg = { id: string; key: string; value: string };

export type EvalToolCall = {
  id: string;
  name: string;
  args: EvalToolArg[];
};

export type EvalTurn = {
  id: string;
  role: EvalTurnRole;
  content: string;
  /**
   * Assistant turns only: `mock` scripts the reply so the conversation can carry
   * on, `evaluation` grades whatever the agent actually says.
   */
  mode: "mock" | "evaluation";
  /** Graded assistant turns only: how the expected content is compared. */
  approach: EvalApproach;
  /** Assistant turns only: tool calls the reply is expected to make. */
  toolCalls: EvalToolCall[];
};

/** Which kind of agent is under test. */
export type EvalTarget = "assistant" | "squad";

export const EVAL_PROVIDERS = ["OpenAI", "Anthropic", "Google", "Groq"] as const;

export const EVAL_MODELS: Record<string, string[]> = {
  OpenAI: ["GPT-4.1", "GPT-4.1 mini", "GPT-4o", "o4-mini"],
  Anthropic: ["Claude Sonnet 4.5", "Claude Opus 4.1", "Claude Haiku 4.5"],
  Google: ["Gemini 2.5 Pro", "Gemini 2.5 Flash"],
  Groq: ["Llama 3.3 70B", "Kimi K2"],
};

export type EvalDraft = {
  name: string;
  description: string;
  /** The judge that grades the graded turns. */
  provider: string;
  model: string;
  target: EvalTarget;
  assistantId: string;
  squadId: string;
  turns: EvalTurn[];
};

export type EvalRunStatus = "Not run" | "Running" | "Passed" | "Failed";

/**
 * A value substituted into `{{placeholders}}` when the evaluation runs.
 *
 * Assistants' prompts and scripted turns are templated — `{{customerName}}`,
 * `{{appointmentDate}}` — and a run needs concrete values for them. Disabled
 * variables are kept in the list but not applied, so a placeholder stays
 * literal and any graded turn that depends on it fails loudly rather than
 * quietly passing against half-rendered text.
 */
export type EvalVariable = {
  id: string;
  key: string;
  value: string;
  enabled: boolean;
};

/** `{{name}}` placeholders referenced by a piece of text. */
export function referencedVariables(text: string): string[] {
  return [...text.matchAll(/{{\s*([\w.-]+)\s*}}/g)].map((match) => match[1]);
}

/** Applies the enabled variables; disabled ones are left as placeholders. */
export function applyVariables(text: string, variables: EvalVariable[]): string {
  return text.replace(/{{\s*([\w.-]+)\s*}}/g, (whole, key: string) => {
    const variable = variables.find((v) => v.key === key && v.enabled && v.value !== "");
    return variable ? variable.value : whole;
  });
}

/** One line of the transcript a run produced, snapshotted at run time. */
export type EvalTranscriptLine = {
  turnId: string;
  role: EvalTurnRole;
  content: string;
  /** Only set for graded turns. */
  graded: boolean;
  approach: EvalApproach | null;
};

export type EvalTurnResult = {
  turnId: string;
  passed: boolean;
  note: string;
};

export type Evaluation = EvalDraft & {
  id: string;
  createdAt: string;
  updatedAt: string;
  lastRunStatus: EvalRunStatus;
  /** Share of graded turns that passed, or null if never run. */
  lastRunScore: number | null;
  lastRunAt: string | null;
  lastRunResults: EvalTurnResult[];
};

export function createTurn(role: EvalTurnRole): EvalTurn {
  return {
    id: crypto.randomUUID(),
    role,
    content: "",
    mode: "mock",
    approach: "Exact",
    toolCalls: [],
  };
}

export function emptyEvalDraft(): EvalDraft {
  return {
    name: "",
    description: "",
    provider: "OpenAI",
    model: "GPT-4.1",
    target: "assistant",
    assistantId: "",
    squadId: "",
    // A conversation needs at least a caller turn and a reply to be worth running.
    turns: [createTurn("user"), createTurn("assistant")],
  };
}
