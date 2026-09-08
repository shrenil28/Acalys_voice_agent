"use client";

/**
 * The evaluation editor at `/evals/new` and `/evals/<id>/edit`.
 *
 * Layout follows the live page: a 52px top bar (back, title, Composer, Save), a
 * scrolling form column with the Add-turn bar pinned to its bottom, and a
 * resizable Test Runs panel on the right.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  Info,
  Play,
  Plus,
  Terminal,
  Trash2,
  TriangleAlert,
  User,
  Users,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { Dropdown, useDismiss } from "../assistants/panel-primitives";
import { useEvals } from "@/features/evals/use-evals";
import { assistantTargets, squadTargets, type EvalTargetOption } from "./eval-targets";
import {
  APPROACH_HINT,
  customPromptStatesVerdict,
  EVAL_APPROACHES,
  EVAL_MODELS,
  EVAL_PROVIDERS,
  TURN_ROLE_LABEL,
  createTurn,
  emptyEvalDraft,
  judgeSystemPrompt,
  type EvalApproach,
  type EvalDraft,
  type EvalJudge,
  type EvalToolCall,
  type EvalTurn,
  referencedVariables,
  templatedTextOf,
  type EvalTurnRole,
  type EvalVariable,
  type Evaluation,
} from "@/types/acalys-eval";

const INPUT_CLASS =
  "h-8 w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1 text-sm text-white outline-none transition-colors placeholder:text-white/35 focus-visible:border-teal-500";

const TEXTAREA_CLASS =
  "w-full rounded-md border border-zinc-800 bg-neutral-900 px-3 py-2 text-sm leading-5 text-white outline-none transition-colors placeholder:text-white/35 focus-visible:border-teal-500";

/** Resize bounds for the Test Runs panel. */
const PANEL_MIN_WIDTH = 320;
const PANEL_MAX_WIDTH = 760;
const PANEL_DEFAULT_WIDTH = 400;

/** The editable half of a stored evaluation, for comparing against the form. */
function draftOf(evaluation: Evaluation): EvalDraft {
  const { name, description, provider, model, target, assistantId, squadId, turns } = evaluation;
  return { name, description, provider, model, target, assistantId, squadId, turns };
}

/** One label / control row of the form column. */
function Row({
  label,
  align = "center",
  children,
}: {
  label?: string;
  align?: "center" | "start";
  children?: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "mt-4 grid grid-cols-1 gap-2 md:grid-cols-[minmax(120px,150px)_1fr] md:gap-4",
        align === "center" ? "items-center" : "items-start",
      )}
    >
      {label ? (
        <label className={cn("block text-left text-sm font-medium leading-5", align === "start" && "md:pt-2")}>
          {label}
        </label>
      ) : (
        <span />
      )}
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** Section heading; `trailing` carries the controls that sit on the same line. */
function SectionHeading({ title, trailing }: { title: string; trailing?: React.ReactNode }) {
  return (
    <div className="mt-6 flex items-center justify-between gap-4 border-t border-zinc-800/80 pt-5">
      <h2 className="text-left font-medium">{title}</h2>
      {trailing}
    </div>
  );
}

/** The small pill switch used for Assistant/Squad and Mock/Evaluation. */
function Switch({ on, onChange, ariaLabel }: { on: boolean; onChange: (on: boolean) => void; ariaLabel: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={ariaLabel}
      onClick={() => onChange(!on)}
      className={cn(
        "relative h-5 w-9 shrink-0 cursor-pointer rounded-full border transition-colors",
        on ? "border-teal-500/60 bg-teal-500/30" : "border-zinc-700 bg-zinc-800",
      )}
    >
      <span
        className={cn(
          "absolute top-0.5 h-4 w-4 rounded-full bg-gray-100 shadow transition-all",
          on ? "left-[18px]" : "left-0.5",
        )}
      />
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Target picker                                                       */

/** Provider badge shown before the agent's name. */
function ProviderBadge({ provider }: { provider: string }) {
  return (
    <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-white/10 text-[9px] font-bold uppercase text-white/80">
      {provider.slice(0, 2)}
    </span>
  );
}

/**
 * Agent picker. Which model an evaluation runs against matters as much as which
 * agent, so each option reads `Name (model-id)`.
 */
function TargetSelect({
  options,
  value,
  placeholder,
  onChange,
}: {
  options: EvalTargetOption[];
  value: string;
  placeholder: string;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const selected = options.find((option) => option.id === value);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={placeholder}
        onClick={() => setOpen((v) => !v)}
        className="flex h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-800 bg-black px-3 text-sm transition-colors hover:border-zinc-700"
      >
        {selected ? (
          <span className="flex min-w-0 items-center gap-2">
            <ProviderBadge provider={selected.provider} />
            <span className="truncate text-white">{selected.name}</span>
            <span className="shrink-0 text-xs text-white/40">({selected.model})</span>
          </span>
        ) : (
          <span className="text-white/60">{placeholder}</span>
        )}
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/60 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div
          role="listbox"
          className="absolute left-0 right-0 top-full z-40 mt-1 overflow-hidden rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-2xl"
        >
          {options.map((option) => (
            <button
              key={option.id}
              type="button"
              role="option"
              aria-selected={option.id === value}
              onClick={() => {
                onChange(option.id);
                setOpen(false);
              }}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-zinc-800",
                option.id === value && "bg-zinc-800/60",
              )}
            >
              <ProviderBadge provider={option.provider} />
              <span className="truncate text-white">{option.name}</span>
              <span className="shrink-0 text-xs text-white/40">({option.model})</span>
              {option.id === value ? <Check className="ml-auto h-4 w-4 shrink-0 text-teal-400" /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The selected agent's prompt, shown read-only as the conversation's turn 0. */
function SystemPromptCard({ prompt }: { prompt: string }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-neutral-900">
      <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/30 px-4 py-2">
        <span className="flex h-7 items-center gap-2 rounded-lg bg-purple-500/10 px-2 text-xs font-medium leading-4 text-purple-400">
          <Terminal className="h-3.5 w-3.5" />
          SYSTEM
          <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-white/70">Read-only</span>
        </span>
        <span className="text-xs text-white/45">System Prompt</span>
      </div>
      <div className="p-4">
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-zinc-800 bg-black px-3 py-2 font-mono text-xs leading-5 text-white/80">
          {prompt}
        </pre>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Turns                                                               */

const ROLE_STYLE: Record<EvalTurnRole, { pill: string; icon: typeof User }> = {
  user: { pill: "bg-blue-500/10 text-blue-500", icon: User },
  assistant: { pill: "bg-green-500/10 text-green-500", icon: Bot },
  tool: { pill: "bg-orange-500/10 text-orange-500", icon: Terminal },
};

const TURN_PLACEHOLDER: Record<EvalTurnRole, string> = {
  user: "user message content...",
  assistant: "Enter assistant response content...",
  tool: "tool message content...",
};

/**
 * The inline tool-call form: a name plus key/value arguments, committed with Save
 * so a half-typed call never lands in the turn.
 */
function ToolCallForm({ onCancel, onSave }: { onCancel: () => void; onSave: (call: EvalToolCall) => void }) {
  const [name, setName] = useState("");
  const [args, setArgs] = useState([{ id: crypto.randomUUID(), key: "", value: "" }]);

  return (
    <div className="mt-2 rounded-lg border border-zinc-800 bg-black/20 p-3">
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Tool name (e.g., get_weather, transfer_call)"
        aria-label="Tool name"
        className={INPUT_CLASS}
      />

      <div className="mt-3 flex items-center justify-between">
        <span className="text-sm font-medium text-white">Arguments</span>
        <button
          type="button"
          onClick={() => setArgs((prev) => [...prev, { id: crypto.randomUUID(), key: "", value: "" }])}
          className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 px-2 text-xs text-white/80 transition-colors hover:bg-zinc-800 hover:text-white"
        >
          <Plus className="h-3.5 w-3.5" />
          Add
        </button>
      </div>

      <div className="mt-2 space-y-2">
        {args.map((arg) => (
          <div key={arg.id} className="flex items-center gap-2">
            <input
              value={arg.key}
              onChange={(e) =>
                setArgs((prev) => prev.map((a) => (a.id === arg.id ? { ...a, key: e.target.value } : a)))
              }
              placeholder="Key"
              aria-label="Argument key"
              className={INPUT_CLASS}
            />
            <input
              value={arg.value}
              onChange={(e) =>
                setArgs((prev) => prev.map((a) => (a.id === arg.id ? { ...a, value: e.target.value } : a)))
              }
              placeholder="Value"
              aria-label="Argument value"
              className={INPUT_CLASS}
            />
            <button
              type="button"
              aria-label="Remove argument"
              onClick={() => setArgs((prev) => prev.filter((a) => a.id !== arg.id))}
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>

      <div className="mt-3 flex items-center justify-end gap-2 border-t border-zinc-800 pt-3">
        <button
          type="button"
          onClick={onCancel}
          className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-3 text-sm text-white/80 transition-colors hover:bg-zinc-800 hover:text-white"
        >
          <X className="h-3.5 w-3.5" />
          Cancel
        </button>
        <button
          type="button"
          disabled={name.trim() === ""}
          onClick={() =>
            onSave({
              id: crypto.randomUUID(),
              name: name.trim(),
              args: args.filter((arg) => arg.key.trim() !== ""),
            })
          }
          className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-teal-600 px-4 text-sm font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Check className="h-3.5 w-3.5" />
          Save
        </button>
      </div>
    </div>
  );
}

/**
 * The rubric an LLM-as-a-judge turn is graded against.
 *
 * Structured fields are the authored form, and the preview shows the exact
 * prompt they compile to — a rubric you cannot read is one you cannot argue
 * with when a run disagrees with you. A hand-written prompt replaces that text
 * wholesale; both are kept, so moving between the two discards neither.
 */
function JudgeFields({
  index,
  judge,
  onChange,
}: {
  index: number;
  judge: EvalJudge;
  onChange: (change: Partial<EvalJudge>) => void;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);

  if (judge.mode === "custom") {
    // A prompt that never says how to answer returns a verdict nothing can
    // read, which then looks like a failing agent rather than a broken rubric.
    const verdictMissing = judge.customPrompt.trim() !== "" && !customPromptStatesVerdict(judge.customPrompt);

    return (
      <div>
        {verdictMissing ? (
          <div className="mb-3 flex gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div className="min-w-0 text-xs leading-5">
              <p className="font-medium text-amber-300">Prompt does not state a verdict</p>
              <p className="text-amber-200/70">
                Tell the judge to answer with one word — pass or fail — or the run cannot read its answer.
              </p>
            </div>
          </div>
        ) : null}

        <label
          htmlFor={`turn-${index}-custom-judge`}
          className="mb-2 block text-xs font-medium leading-4 text-white/60"
        >
          Custom AI Judge Prompt
        </label>
        <textarea
          id={`turn-${index}-custom-judge`}
          value={judge.customPrompt}
          onChange={(e) => onChange({ customPrompt: e.target.value })}
          rows={10}
          placeholder="Enter your custom AI judge prompt..."
          aria-label={`Turn ${index} custom judge prompt`}
          className={cn(TEXTAREA_CLASS, "resize-y")}
        />
        <p className="mt-1.5 text-xs text-white/45">
          Sent to the judge exactly as written. Include the pass and fail instructions yourself — the structured
          criteria are not used while this prompt is in force.
        </p>

        <div className="mt-3 flex justify-end">
          <button
            type="button"
            onClick={() => onChange({ mode: "structured" })}
            className="flex h-8 cursor-pointer items-center rounded-md border border-zinc-800 px-3 text-xs text-white/80 transition-colors hover:bg-zinc-800 hover:text-white"
          >
            Use Structured Fields
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      <label htmlFor={`turn-${index}-pass`} className="mb-2 block text-xs font-medium leading-4 text-white/60">
        Pass Criteria
      </label>
      <textarea
        id={`turn-${index}-pass`}
        value={judge.passCriteria}
        onChange={(e) => onChange({ passCriteria: e.target.value })}
        rows={2}
        placeholder="e.g., Response is helpful and answers the question accurately"
        aria-label={`Turn ${index} pass criteria`}
        className={cn(TEXTAREA_CLASS, "resize-y")}
      />
      <p className="mt-1.5 text-xs text-white/45">The assistant message must meet ALL pass criteria</p>

      <label htmlFor={`turn-${index}-fail`} className="mb-2 mt-4 block text-xs font-medium leading-4 text-white/60">
        Fail Criteria
      </label>
      <textarea
        id={`turn-${index}-fail`}
        value={judge.failCriteria}
        onChange={(e) => onChange({ failCriteria: e.target.value })}
        rows={2}
        placeholder="e.g., Response is rude, inappropriate, or off-topic"
        aria-label={`Turn ${index} fail criteria`}
        className={cn(TEXTAREA_CLASS, "resize-y")}
      />
      <p className="mt-1.5 text-xs text-white/45">ANY fail criterion fails the evaluation</p>

      <div className="mt-4 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-xs font-medium leading-4 text-white/60">Include Conversation Context</p>
          <p className="mt-1 text-xs text-white/45">
            Give the judge the turns before this one. Without them it grades the reply on its own.
          </p>
        </div>
        <Switch
          ariaLabel={`Turn ${index} include conversation context`}
          on={judge.includeContext}
          onChange={(on) => onChange({ includeContext: on })}
        />
      </div>

      <div className="mt-4 flex items-center justify-between gap-4">
        <button
          type="button"
          aria-expanded={previewOpen}
          onClick={() => setPreviewOpen((v) => !v)}
          className="flex cursor-pointer items-center gap-1.5 text-xs text-white/70 transition-colors hover:text-white"
        >
          <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", previewOpen && "rotate-180")} />
          Preview System Prompt
        </button>
        <button
          type="button"
          onClick={() =>
            onChange({
              mode: "custom",
              // Starting from the compiled rubric beats starting from a blank
              // box: the criteria already written are carried into the prompt.
              customPrompt: judge.customPrompt.trim() === "" ? judgeSystemPrompt(judge) : judge.customPrompt,
            })
          }
          className="cursor-pointer text-xs text-teal-400 transition-colors hover:text-teal-300"
        >
          Switch to custom prompt
        </button>
      </div>

      {previewOpen ? (
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-zinc-800 bg-black px-3 py-2 font-mono text-xs leading-5 text-white/80">
          {judgeSystemPrompt(judge)}
        </pre>
      ) : null}
    </div>
  );
}

function TurnCard({
  turn,
  index,
  onChange,
  onRemove,
  removable,
}: {
  turn: EvalTurn;
  /** Displayed turn number, which counts the read-only system turn. */
  index: number;
  onChange: (change: Partial<EvalTurn>) => void;
  onRemove: () => void;
  removable: boolean;
}) {
  const style = ROLE_STYLE[turn.role];
  const RoleIcon = style.icon;
  const [roleOpen, setRoleOpen] = useState(false);
  const [approachOpen, setApproachOpen] = useState(false);
  const [addingTool, setAddingTool] = useState(false);
  const roleRef = useDismiss(roleOpen, () => setRoleOpen(false));
  const approachRef = useDismiss(approachOpen, () => setApproachOpen(false));

  const graded = turn.role === "assistant" && turn.mode === "evaluation";
  // A judged turn states a rubric instead of the reply itself, so it replaces
  // the Expected Content box rather than sitting beside it.
  const judging = graded && turn.approach === "LLM-as-a-judge";

  return (
    <div className="rounded-lg border border-zinc-800 bg-neutral-900">
      <div className="flex items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-900/30 px-4 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <div ref={roleRef} className="relative">
            <button
              type="button"
              aria-haspopup="listbox"
              aria-expanded={roleOpen}
              aria-label={`Turn ${index} role`}
              onClick={() => setRoleOpen((v) => !v)}
              className={cn(
                "flex h-7 w-40 cursor-pointer items-center justify-between rounded-lg px-2 text-xs font-medium leading-4",
                style.pill,
              )}
            >
              <span className="flex items-center gap-1.5">
                <span className="flex h-4 w-4 items-center justify-center">
                  <RoleIcon className="h-3.5 w-3.5" />
                </span>
                {TURN_ROLE_LABEL[turn.role]}
              </span>
              <ChevronDown className="h-3.5 w-3.5" />
            </button>

            {roleOpen ? (
              <div className="absolute left-0 top-full z-40 mt-1 w-40 overflow-hidden rounded-lg border border-zinc-700 bg-neutral-900 py-1 shadow-2xl">
                {(Object.keys(TURN_ROLE_LABEL) as EvalTurnRole[]).map((role) => (
                  <button
                    key={role}
                    type="button"
                    onClick={() => {
                      onChange({ role });
                      setRoleOpen(false);
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs font-medium text-white transition-colors hover:bg-zinc-800"
                  >
                    {TURN_ROLE_LABEL[role]}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {/* Assistant turns are either scripted or graded. */}
          {turn.role === "assistant" ? (
            <div className="flex min-w-0 items-center gap-2 text-xs">
              <span className={cn(turn.mode === "mock" ? "text-white" : "text-white/50")}>Mock</span>
              <Switch
                ariaLabel={`Turn ${index} mode`}
                on={graded}
                onChange={(on) => onChange({ mode: on ? "evaluation" : "mock" })}
              />
              <span className={cn(graded ? "text-white" : "text-white/50")}>Evaluation</span>

              {/* Graded turns choose how the reply is compared. */}
              {graded ? (
                <div ref={approachRef} className="relative ml-2 flex items-center gap-2">
                  <span className="text-white/60">Approach</span>
                  <button
                    type="button"
                    aria-haspopup="listbox"
                    aria-expanded={approachOpen}
                    aria-label={`Turn ${index} approach`}
                    onClick={() => setApproachOpen((v) => !v)}
                    className="flex h-7 w-[150px] cursor-pointer items-center justify-between rounded-md border border-zinc-800 bg-black px-2 text-xs text-white transition-colors hover:border-zinc-700"
                  >
                    {turn.approach}
                    <ChevronDown className="h-3.5 w-3.5 text-white/60" />
                  </button>

                  {approachOpen ? (
                    <div className="absolute right-0 top-full z-40 mt-1 w-[170px] overflow-hidden rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-2xl">
                      {EVAL_APPROACHES.map((approach) => (
                        <button
                          key={approach}
                          type="button"
                          onClick={() => {
                            onChange({ approach: approach as EvalApproach });
                            setApproachOpen(false);
                          }}
                          className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-xs text-white transition-colors hover:bg-zinc-800"
                        >
                          <span className="flex-1">{approach}</span>
                          {turn.approach === approach ? <Check className="h-3.5 w-3.5 text-teal-400" /> : null}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="text-xs text-white/45">Turn {index}</span>
          <button
            type="button"
            aria-label="Remove turn"
            disabled={!removable}
            onClick={onRemove}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-30"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="p-4">
        {turn.role === "assistant" ? (
          <>
            {judging ? (
              <JudgeFields
                index={index}
                judge={turn.judge}
                onChange={(change) => onChange({ judge: { ...turn.judge, ...change } })}
              />
            ) : (
              <>
                <div className="mb-2 flex items-center gap-1">
                  <label className="block text-xs font-medium leading-4 text-white/60">
                    {graded ? "Expected Content" : "Mock Content"}
                  </label>
                  {graded ? <Info className="h-3 w-3 text-white/35" /> : null}
                </div>
                <textarea
                  value={turn.content}
                  onChange={(e) => onChange({ content: e.target.value })}
                  rows={3}
                  placeholder={
                    graded
                      ? turn.approach === "Regex"
                        ? "^(yes|confirmed)"
                        : "What a correct reply must say"
                      : TURN_PLACEHOLDER.assistant
                  }
                  aria-label={`Turn ${index} content`}
                  className={cn(TEXTAREA_CLASS, "resize-y")}
                />
                {graded ? <p className="mt-1.5 text-xs text-white/45">{APPROACH_HINT[turn.approach]}</p> : null}
              </>
            )}

            <div className="mt-4 flex items-center justify-between">
              <label className="text-xs font-medium leading-4 text-white/60">
                {graded ? "Expected Tool Calls" : "Tool Calls"}
              </label>
              <button
                type="button"
                onClick={() => setAddingTool(true)}
                className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-white/80 transition-colors hover:bg-zinc-800 hover:text-white"
              >
                <Plus className="h-3.5 w-3.5" />
                Add Tool Call
              </button>
            </div>

            {turn.toolCalls.length > 0 ? (
              <ul className="mt-2 space-y-1.5">
                {turn.toolCalls.map((call) => (
                  <li
                    key={call.id}
                    className="flex items-center gap-2 rounded-md border border-zinc-800 bg-black/30 px-3 py-2"
                  >
                    <span className="font-mono text-xs text-teal-300">{call.name}</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-xs text-white/45">
                      {call.args.length === 0
                        ? "{}"
                        : `{ ${call.args.map((arg) => `${arg.key}: ${arg.value}`).join(", ")} }`}
                    </span>
                    <button
                      type="button"
                      aria-label={`Remove ${call.name}`}
                      onClick={() => onChange({ toolCalls: turn.toolCalls.filter((c) => c.id !== call.id) })}
                      className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}

            {addingTool ? (
              <ToolCallForm
                onCancel={() => setAddingTool(false)}
                onSave={(call) => {
                  onChange({ toolCalls: [...turn.toolCalls, call] });
                  setAddingTool(false);
                }}
              />
            ) : null}
          </>
        ) : (
          <textarea
            value={turn.content}
            onChange={(e) => onChange({ content: e.target.value })}
            rows={3}
            placeholder={TURN_PLACEHOLDER[turn.role]}
            aria-label={`Turn ${index} content`}
            className={cn(TEXTAREA_CLASS, "resize-none")}
          />
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Test runs panel                                                     */

function TestRunsPanel({
  evaluation,
  variables,
  onVariableAdd,
  onVariableChange,
  onVariableRemove,
  onRun,
  onClose,
}: {
  evaluation: Evaluation | null;
  variables: EvalVariable[];
  onVariableAdd: () => void;
  onVariableChange: (id: string, change: Partial<EvalVariable>) => void;
  onVariableRemove: (id: string) => void;
  onRun: () => void;
  onClose: () => void;
}) {
  const [width, setWidth] = useState(PANEL_DEFAULT_WIDTH);
  const [dragging, setDragging] = useState(false);

  const turnLabel = (turnId: string) => {
    const index = evaluation?.turns.findIndex((t) => t.id === turnId) ?? -1;
    return index >= 0 ? `Turn ${index}` : "Turn";
  };

  /** Drag the left edge to resize. Width is clamped so neither side collapses. */
  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(true);

    const onMove = (moveEvent: PointerEvent) => {
      const next = window.innerWidth - moveEvent.clientX;
      setWidth(Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, next)));
    };
    const onUp = () => {
      setDragging(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return (
    <div
      style={{ width }}
      className={cn(
        "relative shrink-0 overflow-hidden border-l border-zinc-800 bg-neutral-900",
        dragging && "select-none",
      )}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize Test Runs panel"
        onPointerDown={startResize}
        className="absolute left-0 top-0 z-20 h-full w-2 cursor-col-resize"
      >
        <div
          className={cn(
            "absolute left-0 top-1/2 h-16 w-1 -translate-y-1/2 rounded-r-md transition-colors",
            dragging ? "bg-white/35" : "bg-zinc-800",
          )}
        />
      </div>

      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between border-b border-zinc-800 p-3">
          <h3 className="px-4 text-lg font-semibold leading-7">Test Runs</h3>
          <button
            type="button"
            aria-label="Close panel"
            onClick={onClose}
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/70 transition-colors hover:bg-zinc-800 hover:text-zinc-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-auto">
          <div className="border-b border-zinc-800 p-4">
            <h3 className="font-medium">Assistant Variables</h3>
            <p className="mt-1 text-xs leading-5 text-white/45">
              Values for the {"{{placeholders}}"} in this agent&apos;s prompt and turns. Disable one to leave its
              placeholder literal — anything graded against it then fails instead of passing on template text.
            </p>

            {variables.length > 0 ? (
              <ul className="mt-3 space-y-2">
                {variables.map((variable) => {
                  const missing = variable.enabled && variable.value.trim() === "";
                  return (
                    <li key={variable.id} className="flex items-center gap-2">
                      <Switch
                        ariaLabel={`Use ${variable.key || "variable"}`}
                        on={variable.enabled}
                        onChange={(on) => onVariableChange(variable.id, { enabled: on })}
                      />
                      <input
                        value={variable.key}
                        onChange={(e) => onVariableChange(variable.id, { key: e.target.value })}
                        placeholder="key"
                        aria-label="Variable name"
                        className={cn(
                          "h-8 w-[38%] rounded-md border border-zinc-800 bg-black px-2 font-mono text-xs text-white outline-none transition-colors placeholder:text-white/35 focus-visible:border-teal-500",
                          !variable.enabled && "opacity-50",
                        )}
                      />
                      <input
                        value={variable.value}
                        onChange={(e) => onVariableChange(variable.id, { value: e.target.value })}
                        placeholder="value"
                        aria-label="Variable value"
                        className={cn(
                          "h-8 min-w-0 flex-1 rounded-md border bg-black px-2 text-xs text-white outline-none transition-colors placeholder:text-white/35 focus-visible:border-teal-500",
                          missing ? "border-amber-500/50" : "border-zinc-800",
                          !variable.enabled && "opacity-50",
                        )}
                      />
                      <button
                        type="button"
                        aria-label={`Remove ${variable.key || "variable"}`}
                        onClick={() => onVariableRemove(variable.id)}
                        className="flex h-8 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : null}

            <div className="mt-3 flex">
              <button
                type="button"
                aria-label="Add variable"
                onClick={onVariableAdd}
                className="flex h-8 w-10 cursor-pointer items-center justify-center rounded-lg border border-zinc-800/50 text-white/50 transition-colors hover:border-zinc-800 hover:bg-zinc-900/50 hover:text-white"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="border-b border-zinc-800 p-4">
            <div className="flex items-center justify-between">
              <h2 className="text-xl font-medium leading-7">Results</h2>
              <button
                type="button"
                disabled={!evaluation || evaluation.lastRunStatus === "Running"}
                onClick={onRun}
                title={evaluation ? undefined : "Save the evaluation before running it"}
                className="flex h-9 w-24 cursor-pointer items-center justify-center gap-2 rounded-lg bg-zinc-800/50 text-sm font-medium transition-colors hover:bg-zinc-900 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Play className="h-4 w-4" />
                Test
              </button>
            </div>
          </div>

          <div className="p-4">
            {evaluation?.lastRunStatus === "Running" ? (
              <div className="flex flex-col items-center justify-center p-8 text-center">
                <p className="text-sm leading-5 text-white/80">Evaluation test is running...</p>
              </div>
            ) : !evaluation || evaluation.lastRunAt === null ? (
              <div className="flex flex-col items-center justify-center p-8 text-center">
                <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-white/5">
                  <Play className="h-6 w-6 text-white/40" />
                </div>
                <p className="text-sm leading-5 text-white/60">
                  {evaluation
                    ? "Click the Test button to run this evaluation"
                    : "Save this evaluation, then click Test to run it"}
                </p>
              </div>
            ) : (
              <div>
                <div
                  className={cn(
                    "mb-3 flex items-center justify-between rounded-lg border px-3 py-2 text-sm",
                    evaluation.lastRunStatus === "Passed"
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                      : "border-rose-500/30 bg-rose-500/10 text-rose-300",
                  )}
                >
                  <span className="font-medium">{evaluation.lastRunStatus}</span>
                  <span className="font-mono tabular-nums">{evaluation.lastRunScore}%</span>
                </div>

                {evaluation.lastRunResults.length === 0 ? (
                  <p className="text-sm text-white/50">
                    No graded turns yet — switch an assistant turn to Evaluation to grade it.
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {evaluation.lastRunResults.map((result) => (
                      <li key={result.turnId} className="rounded-lg border border-zinc-800 bg-black/30 px-3 py-2">
                        <div className="flex items-center justify-between">
                          <span className="text-sm text-white/85">{turnLabel(result.turnId)}</span>
                          <span
                            className={cn(
                              "rounded-full px-2 py-0.5 text-xs",
                              result.passed
                                ? "bg-emerald-500/10 text-emerald-300"
                                : "bg-rose-500/10 text-rose-300",
                            )}
                          >
                            {result.passed ? "Passed" : "Failed"}
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-white/45">{result.note}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */

/**
 * Waits for storage before mounting the form: on the first client render the
 * store still reads empty, and seeding the form from that would show a blank
 * editor for an evaluation that exists.
 */
export function EvalEditorView({ evaluationId }: { evaluationId?: string }) {
  const { evaluations, hydrated } = useEvals();

  if (evaluationId && !hydrated) {
    return <div className="h-full w-full bg-neutral-900" />;
  }

  const stored = evaluationId ? (evaluations.find((e) => e.id === evaluationId) ?? null) : null;

  return (
    <EvalEditorForm
      // Remount if the record is replaced, so the form never shows stale values.
      key={stored?.updatedAt ?? evaluationId ?? "new"}
      evaluationId={evaluationId}
      initial={stored ? draftOf(stored) : emptyEvalDraft()}
    />
  );
}

function EvalEditorForm({ evaluationId, initial }: { evaluationId?: string; initial: EvalDraft }) {
  const router = useRouter();
  const { evaluations, createEval, updateEval, runEval } = useEvals();

  const [draft, setDraft] = useState<EvalDraft>(initial);
  const [panelOpen, setPanelOpen] = useState(true);

  const current = evaluationId ? (evaluations.find((e) => e.id === evaluationId) ?? null) : null;
  /* The Save button reads "Saved" while the form matches what's stored, which is
   * how the live editor shows there is nothing to commit. */
  const dirty = current === null || JSON.stringify(draftOf(current)) !== JSON.stringify(draft);

  const targets = useMemo(
    () => (draft.target === "assistant" ? assistantTargets() : squadTargets()),
    [draft.target],
  );
  const selectedTarget = targets.find(
    (option) => option.id === (draft.target === "assistant" ? draft.assistantId : draft.squadId),
  );
  const showSystemTurn = selectedTarget !== undefined && selectedTarget.systemPrompt !== "";
  const models = EVAL_MODELS[draft.provider] ?? EVAL_MODELS.OpenAI;

  /* Variables are run inputs rather than part of the saved evaluation, so they
   * live here and are handed to the run. Placeholders found in the prompt and
   * the turns are listed automatically; extra ones can be added by hand. */
  const [variables, setVariables] = useState<EvalVariable[]>([]);

  const detected = useMemo(() => {
    const text = [selectedTarget?.systemPrompt ?? "", ...draft.turns.flatMap(templatedTextOf)].join("\n");
    return [...new Set(referencedVariables(text))];
  }, [selectedTarget, draft.turns]);

  const panelVariables = useMemo(() => {
    const listed = variables.map((variable) => variable.key);
    const discovered = detected
      .filter((key) => !listed.includes(key))
      .map((key) => ({ id: `detected:${key}`, key, value: "", enabled: true }));
    return [...discovered, ...variables];
  }, [detected, variables]);

  /** Editing a detected placeholder promotes it into the editable list. */
  const changeVariable = (id: string, change: Partial<EvalVariable>) =>
    setVariables((prev) => {
      if (prev.some((variable) => variable.id === id)) {
        return prev.map((variable) => (variable.id === id ? { ...variable, ...change } : variable));
      }
      const promoted = panelVariables.find((variable) => variable.id === id);
      return promoted ? [...prev, { ...promoted, ...change }] : prev;
    });

  const edit = (change: Partial<EvalDraft>) => setDraft((prev) => ({ ...prev, ...change }));

  const editTurn = (id: string, change: Partial<EvalTurn>) =>
    setDraft((prev) => ({
      ...prev,
      turns: prev.turns.map((turn) => (turn.id === id ? { ...turn, ...change } : turn)),
    }));

  const addTurn = (role: EvalTurnRole) =>
    setDraft((prev) => ({ ...prev, turns: [...prev.turns, createTurn(role)] }));

  const save = () => {
    if (!draft.name.trim() || !dirty) return;
    if (evaluationId) {
      // Editing stays put — the button just settles into "Saved".
      updateEval(evaluationId, draft);
      return;
    }
    // A brand-new evaluation shows up in the list, so that's where we land.
    createEval(draft);
    router.push("/evals");
  };

  return (
    <div className="flex h-full w-full overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex h-[52px] shrink-0 items-center border-b border-zinc-800">
          <div className="flex flex-1 items-center gap-3 px-4">
            <Link
              href="/evals"
              aria-label="Go back"
              className="flex h-8 w-8 items-center justify-center rounded-md text-white/80 transition-colors hover:bg-zinc-800 hover:text-zinc-50"
            >
              <ArrowLeft className="h-5 w-5" />
            </Link>
            <h1 className="font-semibold">{evaluationId ? "Edit Evaluation" : "Create Evaluation"}</h1>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 pr-4">
            <Link
              href="/"
              aria-label="Open Composer"
              className="flex h-8 items-center gap-2 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
            >
              <span className="relative flex h-5 w-5 items-center justify-center">
                <span
                  aria-hidden
                  className="absolute h-[18px] w-[18px] rounded-full bg-[radial-gradient(circle,rgba(83,185,171,0.6)_0%,rgba(83,185,171,0.3)_45%,rgba(0,0,0,0)_75%)] opacity-70 blur-sm"
                />
                <ComposerIcon className="relative z-10 h-3.5 w-3.5 rotate-45 text-teal-400" />
              </span>
              Composer
            </Link>
            <button
              type="button"
              onClick={save}
              disabled={!draft.name.trim() || !dirty}
              className={cn(
                "flex h-8 min-w-[86px] items-center justify-center rounded-md px-3 text-sm font-bold text-white transition-colors",
                dirty
                  ? "cursor-pointer bg-teal-500 hover:bg-teal-400 disabled:cursor-not-allowed disabled:opacity-50"
                  : "cursor-default bg-teal-600/70 text-white/80",
              )}
            >
              {dirty ? "Save" : "Saved"}
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-auto p-4 md:p-6">
          <div className="mx-auto max-w-screen-md">
            <div className="grid grid-cols-1 items-center gap-2 md:grid-cols-[minmax(120px,150px)_1fr] md:gap-4">
              <label className="block text-left text-sm font-medium leading-5">Eval Name</label>
              <input
                value={draft.name}
                onChange={(e) => edit({ name: e.target.value })}
                maxLength={80}
                placeholder="Enter evaluation name"
                aria-label="Eval Name"
                className={INPUT_CLASS}
              />
            </div>

            <Row label="Description" align="start">
              <textarea
                value={draft.description}
                onChange={(e) => edit({ description: e.target.value })}
                rows={3}
                maxLength={500}
                placeholder="Describe what this evaluation will test"
                aria-label="Description"
                className={cn(TEXTAREA_CLASS, "h-[76px] resize-y bg-transparent")}
              />
            </Row>

            <SectionHeading title="Evaluator" />

            <Row label="Provider">
              <Dropdown
                ariaLabel="Provider"
                value={draft.provider}
                options={EVAL_PROVIDERS.map((p) => ({ value: p, label: p }))}
                onChange={(provider) =>
                  edit({ provider, model: (EVAL_MODELS[provider] ?? EVAL_MODELS.OpenAI)[0] })
                }
              />
            </Row>

            <Row label="Model">
              <Dropdown
                ariaLabel="Model"
                value={draft.model}
                options={models.map((m) => ({ value: m, label: m }))}
                onChange={(model) => edit({ model })}
              />
            </Row>

            {/* Assistant / Squad rides on the heading row, as on the live page. */}
            <SectionHeading
              title="Conversation Turns"
              trailing={
                <div className="flex items-center gap-3">
                  <span className="flex items-center gap-1.5">
                    <User className={cn("h-4 w-4", draft.target === "assistant" ? "text-white" : "text-white/40")} />
                    <label
                      className={cn(
                        "text-sm font-medium",
                        draft.target === "assistant" ? "text-white" : "text-white/50",
                      )}
                    >
                      Assistant
                    </label>
                  </span>
                  <Switch
                    ariaLabel="Target kind"
                    on={draft.target === "squad"}
                    onChange={(on) => edit({ target: on ? "squad" : "assistant" })}
                  />
                  <span className="flex items-center gap-1.5">
                    <Users className={cn("h-4 w-4", draft.target === "squad" ? "text-white" : "text-white/40")} />
                    <label
                      className={cn("text-sm font-medium", draft.target === "squad" ? "text-white" : "text-white/50")}
                    >
                      Squad
                    </label>
                  </span>
                </div>
              }
            />

            <div className="mt-4">
              <TargetSelect
                options={targets}
                value={draft.target === "assistant" ? draft.assistantId : draft.squadId}
                placeholder={draft.target === "assistant" ? "Select an assistant" : "Select a squad"}
                onChange={(id) => edit(draft.target === "assistant" ? { assistantId: id } : { squadId: id })}
              />
            </div>

            <div className="mt-4 space-y-4">
              {/* The chosen agent's prompt leads the conversation, read-only. */}
              {showSystemTurn && selectedTarget ? <SystemPromptCard prompt={selectedTarget.systemPrompt} /> : null}

              {draft.turns.map((turn, index) => (
                <TurnCard
                  key={turn.id}
                  turn={turn}
                  index={showSystemTurn ? index + 1 : index}
                  removable={draft.turns.length > 1}
                  onChange={(change) => editTurn(turn.id, change)}
                  onRemove={() => setDraft((prev) => ({ ...prev, turns: prev.turns.filter((t) => t.id !== turn.id) }))}
                />
              ))}
            </div>
          </div>
        </div>

        {/* Pinned Add-turn bar — always reachable, however long the script gets. */}
        <div className="shrink-0 border-t border-zinc-800 bg-neutral-900 p-4">
          <div className="mx-auto grid max-w-screen-md grid-cols-1 gap-2 md:grid-cols-3">
            {(
              [
                ["user", "Add User"],
                ["assistant", "Add Assistant"],
                ["tool", "Add Tool Response"],
              ] as [EvalTurnRole, string][]
            ).map(([role, label]) => (
              <button
                key={role}
                type="button"
                onClick={() => addTurn(role)}
                className="flex h-9 w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-zinc-800/50 px-3 text-sm font-medium text-white transition-colors hover:border-zinc-800 hover:bg-zinc-900/50"
              >
                <Plus className="h-4 w-4" />
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {panelOpen ? (
        <TestRunsPanel
          evaluation={current}
          variables={panelVariables}
          onVariableAdd={() =>
            setVariables((prev) => [...prev, { id: crypto.randomUUID(), key: "", value: "", enabled: true }])
          }
          onVariableChange={changeVariable}
          onVariableRemove={(id) =>
            setVariables((prev) => {
              // Removing a detected placeholder means "don't substitute it".
              if (prev.some((variable) => variable.id === id)) {
                return prev.filter((variable) => variable.id !== id);
              }
              const detectedVariable = panelVariables.find((variable) => variable.id === id);
              return detectedVariable ? [...prev, { ...detectedVariable, enabled: false }] : prev;
            })
          }
          onRun={() =>
            current && runEval(current.id, selectedTarget?.name ?? "No assistant", panelVariables)
          }
          onClose={() => setPanelOpen(false)}
        />
      ) : null}
    </div>
  );
}
