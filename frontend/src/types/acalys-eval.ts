import { liquidVariables, renderLiquidPreview, valuesFromPaths } from "@/features/variables/liquid-template";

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

/**
 * How an LLM-as-a-judge turn states its rubric.
 *
 * `structured` is the authored form — pass and fail criteria the editor compiles
 * into the judge's system prompt — and `custom` is that prompt written by hand.
 * Both are kept side by side, so switching modes never discards what was
 * written; the mode alone decides which one grades the turn.
 */
export type EvalJudgeMode = "structured" | "custom";

export type EvalJudge = {
  mode: EvalJudgeMode;
  /** Every criterion must hold for the reply to pass. */
  passCriteria: string;
  /** Any criterion triggering fails the reply, whatever the pass criteria say. */
  failCriteria: string;
  /** Whether the judge is shown the turns before the one it grades. */
  includeContext: boolean;
  /** Used verbatim as the judge's system prompt when `mode` is `custom`. */
  customPrompt: string;
};

export function emptyJudge(): EvalJudge {
  return {
    mode: "structured",
    passCriteria: "",
    failCriteria: "",
    // Grading a reply blind to what was asked misreads it, so context is on.
    includeContext: true,
    customPrompt: "",
  };
}

/**
 * The judge's system prompt.
 *
 * A custom prompt is passed through untouched — that is the point of it. A
 * structured rubric is compiled here, and the same text is what the editor
 * previews, so what is shown is what the judge is asked.
 */
export function judgeSystemPrompt(judge: EvalJudge): string {
  if (judge.mode === "custom") return judge.customPrompt;

  const pass = judge.passCriteria.trim();
  const fail = judge.failCriteria.trim();

  return [
    "You are grading one assistant reply from a voice conversation.",
    "",
    judge.includeContext
      ? "The conversation up to that reply is given as context. Use it to understand the reply, but grade only the last assistant message."
      : "You are given only that reply. Grade it on its own; assume nothing about the rest of the conversation.",
    "",
    "Pass criteria — all of these must hold:",
    pass === "" ? "(none written — the turn cannot pass)" : pass,
    "",
    "Fail criteria — any one of these fails the reply:",
    fail === "" ? "(none)" : fail,
    "",
    "The reply passes only when every pass criterion holds and no fail criterion is triggered.",
    "",
    "Answer with exactly one word, pass or fail. No punctuation, no explanation.",
  ].join("\n");
}

/**
 * A custom prompt that never tells the judge how to answer gets an unusable
 * verdict back, which reads as a failing agent rather than a broken rubric.
 */
export function customPromptStatesVerdict(prompt: string): boolean {
  const text = prompt.toLowerCase();
  return text.includes("pass") && text.includes("fail");
}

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
  /** LLM-as-a-judge turns only: the rubric the judge grades against. */
  judge: EvalJudge;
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
  return liquidVariables(text);
}

/** Applies the enabled variables; disabled ones are left as placeholders. */
export function applyVariables(text: string, variables: EvalVariable[]): string {
  return renderLiquidPreview(text, valuesFromPaths(
    variables.filter((variable) => variable.enabled && variable.value !== ""),
  ));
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
    judge: emptyJudge(),
    toolCalls: [],
  };
}

/**
 * Fills in a stored turn's judge rubric.
 *
 * Evaluations written before the rubric existed held the judge's instruction in
 * the turn's content, so that text becomes the pass criteria instead of being
 * dropped — an old evaluation keeps grading against what it was given.
 */
export function judgeOf(turn: Partial<EvalTurn>): EvalJudge {
  const base = emptyJudge();
  if (turn.judge) return { ...base, ...turn.judge };
  const carried = turn.approach === "LLM-as-a-judge" ? (turn.content ?? "").trim() : "";
  return carried === "" ? base : { ...base, passCriteria: carried };
}

/**
 * The parts of a turn that variables are substituted into, in the order they
 * are required: a judged turn is written as a rubric rather than as a reply, so
 * its criteria — not its content — are what a run renders and checks.
 *
 * Only the rubric actually in force is listed. A prompt kept aside for the mode
 * that is not selected must not put a placeholder in the run's variable panel.
 */
export function templatedTextOf(turn: EvalTurn): string[] {
  const graded = turn.role === "assistant" && turn.mode === "evaluation";
  if (!graded || turn.approach !== "LLM-as-a-judge") return [turn.content];
  return turn.judge.mode === "custom"
    ? [turn.judge.customPrompt]
    : [turn.judge.passCriteria, turn.judge.failCriteria];
}

/**
 * The text a turn contributes to the transcript: what a scripted turn says, and
 * for a graded turn what the reply is held against.
 */
export function expectationOf(turn: EvalTurn): string {
  return templatedTextOf(turn)
    .filter((text) => text.trim() !== "")
    .join("\n\n");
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
