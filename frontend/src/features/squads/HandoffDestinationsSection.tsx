"use client";

import { ArrowRight, PhoneForwarded, RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";
import { Dropdown } from "../assistants/panel-primitives";
import { ExtractionPlanBuilder } from "./ExtractionPlanBuilder";
import { VariableTemplateEditor } from "@/features/variables/VariableTemplateEditor";
import { extractionIssue, type HandoffIssue } from "./handoff-validation";
import type { VariableSuggestion } from "@/features/variables/variable-catalog";
import {
  CONTEXT_HISTORY_MODES,
  DEFAULT_CONTEXT_PLAN,
  SUMMARY_HISTORY_MODE,
  type ContextHistoryMode,
  type SquadContextPlan,
  type SquadDestination,
  type SquadHandoffTool,
} from "@/types/acalys-squad";

/**
 * The destinations one handoff tool can send control to.
 *
 * A tool is ONE function the model can call; a destination is one place that call can land.
 * Drawing a second wire from the same tool handle adds a destination here rather than a tool,
 * which is why this section is where a multi-way handoff is actually configured.
 *
 * Each destination states its own context and extraction plans. Absent, they inherit the
 * tool's -- and that distinction is preserved rather than resolved on load, because an empty
 * plan is a decision ("carry nothing") and inheriting is the absence of one.
 */

const HISTORY_HINTS: Record<ContextHistoryMode, string> = {
  full: "The whole conversation moves with the caller.",
  "last-n": "Only the most recent messages move with the caller.",
  "user-assistant": "Spoken turns only. System prompts, tool calls and tool results are dropped.",
  "previous-assistant":
    "What happened BEFORE this member took over. Its own turns are withheld from the destination.",
  none: "Nothing is carried. The destination starts with a clean context.",
  summary: "The prior conversation is condensed by a model before it is carried.",
};

/** What the tool falls back to, so an inheriting destination can show what it will actually do. */
function toolHistoryMode(tool: SquadHandoffTool): ContextHistoryMode {
  const mode = (tool.contextEngineeringPlan as { historyMode?: ContextHistoryMode }).historyMode;
  return mode ?? DEFAULT_CONTEXT_PLAN.historyMode;
}

export function HandoffDestinationsSection({
  tool,
  fromMemberName,
  onChange,
  variableSuggestions,
  issues,
}: {
  tool: SquadHandoffTool;
  /** The member this tool belongs to, so each card can name both ends of the transfer. */
  fromMemberName: string;
  onChange: (destinations: SquadDestination[]) => void;
  variableSuggestions?: readonly VariableSuggestion[];
  issues?: readonly HandoffIssue[];
}) {
  const { destinations } = tool;

  return (
    <section className="rounded-xl border border-[#242427] bg-[#141416]">
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <h3 className="text-sm font-semibold text-white">Destinations ({destinations.length})</h3>
        {destinations.length > 1 ? (
          // With one destination the tool takes no arguments. With several, the model is given
          // a required `destination` argument and chooses -- so the descriptions below stop
          // being documentation and start being the routing signal.
          <span className="text-[11px] text-white/40">The model chooses between these</span>
        ) : null}
      </div>

      <div className="space-y-3 px-4 pb-4">
        {destinations.length === 0 ? (
          <div className="rounded-lg border border-dashed border-zinc-800 py-10 text-center">
            <PhoneForwarded className="mx-auto h-6 w-6 text-white/25" />
            <p className="mt-2.5 text-sm font-medium text-white">No destinations yet</p>
            <p className="mt-1 text-xs leading-4 text-white/40">
              Drag from this tool&apos;s handle on the canvas to an assistant to add one.
            </p>
          </div>
        ) : (
          destinations.map((destination, index) => (
            <DestinationCard
              key={destination.id}
              destination={destination}
              tool={tool}
              fromMemberName={fromMemberName}
              position={index + 1}
              variableSuggestions={variableSuggestions}
              issues={issues}
              onChange={(updates) =>
                onChange(
                  destinations.map((item) =>
                    item.id === destination.id ? ({ ...item, ...updates } as SquadDestination) : item,
                  ),
                )
              }
            />
          ))
        )}
      </div>
    </section>
  );
}

/** What a destination points at, in the words the canvas uses for it. */
function targetLabel(destination: SquadDestination): string {
  if (destination.kind === "member") return destination.toMemberName || "Unnamed member";
  if (destination.kind === "squad") return destination.toSquadId || "Another squad";
  if (destination.kind === "transient-squad") return destination.entryMemberName || "Inline squad";
  return "Routing server";
}

function DestinationCard({
  destination,
  tool,
  fromMemberName,
  position,
  onChange,
  variableSuggestions,
  issues,
}: {
  destination: SquadDestination;
  tool: SquadHandoffTool;
  fromMemberName: string;
  position: number;
  onChange: (updates: Partial<SquadDestination>) => void;
  variableSuggestions?: readonly VariableSuggestion[];
  issues?: readonly HandoffIssue[];
}) {
  const inheriting = destination.contextPlan === null;
  const plan: SquadContextPlan = destination.contextPlan ?? {
    ...DEFAULT_CONTEXT_PLAN,
    historyMode: toolHistoryMode(tool),
  };
  const target = targetLabel(destination);

  const patchPlan = (updates: Partial<SquadContextPlan>) =>
    onChange({ contextPlan: { ...plan, ...updates } });

  const setMode = (historyMode: ContextHistoryMode) => {
    // Parameters only exist for the mode that uses them: the control plane rejects a
    // `lastMessageCount` on any other mode, so a leftover would fail the next save.
    const next: SquadContextPlan = { ...plan, historyMode };
    if (historyMode !== "last-n") delete next.lastMessageCount;
    if (historyMode !== "summary") delete next.summaryPrompt;
    if (historyMode === "last-n" && next.lastMessageCount === undefined) next.lastMessageCount = 10;
    onChange({ contextPlan: next });
  };

  const modeOptions: { value: ContextHistoryMode; label: string }[] = CONTEXT_HISTORY_MODES.map(
    (mode) => ({ value: mode.value, label: mode.label }),
  );
  // Listed only when it is already in use, so a mode configured through the API cannot be
  // silently rewritten by an editor that had no way to display it.
  if (plan.historyMode === SUMMARY_HISTORY_MODE.value) {
    modeOptions.push({ ...SUMMARY_HISTORY_MODE });
  }

  return (
    <div className="rounded-lg border border-[#242427] bg-[#191919] p-4">
      <div className="mb-3.5 flex min-w-0 items-center gap-2 text-sm font-medium">
        <span className="truncate text-white/70">{fromMemberName || "This member"}</span>
        <ArrowRight className="h-3.5 w-3.5 shrink-0 text-teal-400" />
        <span className="truncate text-white">{target}</span>
      </div>

      <div className="mb-4">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <p className="text-sm font-medium text-white">Context Engineering Plan</p>
          {inheriting ? (
            <span className="text-[11px] text-white/35">Inherited from tool</span>
          ) : (
            <button
              type="button"
              onClick={() => onChange({ contextPlan: null })}
              className="flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-white/45 transition-colors hover:bg-white/5 hover:text-white"
            >
              <RotateCcw className="h-3 w-3" />
              Inherit from tool
            </button>
          )}
        </div>
        <Dropdown
          value={plan.historyMode}
          options={modeOptions}
          onChange={(value) => setMode(value as ContextHistoryMode)}
          ariaLabel={`Destination ${position} context engineering plan`}
        />
        <p className="mt-1.5 text-xs leading-4 text-white/40">{HISTORY_HINTS[plan.historyMode]}</p>

        {plan.historyMode === "last-n" ? (
          <div className="mt-2.5">
            <p className="mb-1.5 text-xs font-medium text-white/70">Messages to carry</p>
            <input
              type="number"
              min={1}
              max={200}
              value={plan.lastMessageCount ?? 10}
              onChange={(event) => {
                // Clamped to the range the control plane accepts, so an out-of-range keystroke
                // cannot become a save that fails on a field the author cannot see.
                const parsed = Number.parseInt(event.target.value, 10);
                const count = Number.isNaN(parsed) ? 1 : Math.min(200, Math.max(1, parsed));
                patchPlan({ lastMessageCount: count });
              }}
              aria-label={`Destination ${position} messages to carry`}
              className={cn(INPUT, "max-w-[140px]")}
            />
          </div>
        ) : null}

        {plan.historyMode === "summary" ? (
          <div className="mt-2.5">
            <p className="mb-1.5 text-xs font-medium text-white/70">Summary prompt</p>
            <VariableTemplateEditor
              value={plan.summaryPrompt ?? ""}
              onChange={(summaryPrompt) => patchPlan({ summaryPrompt })}
              rows={3}
              placeholder="How the prior conversation should be condensed before it is carried"
              ariaLabel={`Destination ${position} summary prompt`}
              suggestions={variableSuggestions}
              className={cn(INPUT, "resize-y")}
            />
          </div>
        ) : null}
      </div>

      <div className="mb-4">
        <div className="mb-1 flex items-center justify-between gap-2">
          <p className="text-sm font-medium text-white">Variable Extraction Plan</p>
          {destination.extraction === null ? (
            <span className="text-[11px] text-white/35">Inherited from tool</span>
          ) : (
            <button
              type="button"
              onClick={() => onChange({ extraction: null })}
              className="flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-white/45 transition-colors hover:bg-white/5 hover:text-white"
            >
              <RotateCcw className="h-3 w-3" />
              Inherit from tool
            </button>
          )}
        </div>
        <p className="mb-2.5 text-xs leading-4 text-white/40">
          Define variables to extract from the conversation before transferring. These will be
          available to the destination assistant.
        </p>
        <ExtractionPlanBuilder
          fields={destination.extraction ?? []}
          onChange={(fields) => onChange({ extraction: fields })}
          idPrefix={`Destination ${position}`}
          issueFor={(fieldId) => extractionIssue(issues ?? [], destination.id, fieldId)?.message}
        />
      </div>

      <div>
        <p className="mb-1.5 text-sm font-medium text-white">Description</p>
        <VariableTemplateEditor
          value={destination.condition}
          onChange={(condition) => onChange({ condition })}
          rows={3}
          placeholder="When should the assistant hand off to this destination?"
          ariaLabel={`Destination ${position} description`}
          suggestions={variableSuggestions}
          className={cn(INPUT, "resize-y")}
        />
      </div>

      <div className="mt-4">
        <p className="mb-1.5 text-sm font-medium text-white">Transfer message</p>
        <VariableTemplateEditor
          value={destination.message}
          onChange={(message) => onChange({ message })}
          rows={2}
          placeholder="Optional message spoken before this transfer"
          ariaLabel={`Destination ${position} transfer message`}
          suggestions={variableSuggestions}
          className={cn(INPUT, "resize-y")}
        />
      </div>

      <DestinationVariableValues destination={destination} onChange={onChange} />
    </div>
  );
}

function DestinationVariableValues({ destination, onChange }: { destination: SquadDestination; onChange: (updates: Partial<SquadDestination>) => void }) {
  const raw = destination.assistantOverrides.variableValues;
  const values = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const setValues = (next: Record<string, unknown>) => onChange({ assistantOverrides: { ...destination.assistantOverrides, variableValues: next } });
  return (
    <div className="mt-4 border-t border-zinc-800 pt-4">
      <div className="flex items-center justify-between gap-2">
        <div><p className="text-sm font-medium text-white">Destination variable values</p><p className="mt-1 text-xs text-white/40">Static overrides applied at handoff. Liquid text remains literal for Vapi compatibility.</p></div>
        <button type="button" onClick={() => setValues({ ...values, "": "" })} className="rounded border border-zinc-700 px-2 py-1 text-xs text-white/70 hover:bg-white/5">Add</button>
      </div>
      <div className="mt-3 space-y-2">
        {Object.entries(values).map(([name, value], index) => (
          <div key={`${name}:${index}`} className="grid grid-cols-[1fr_1fr_30px] gap-2">
            <input value={name} aria-label={`Destination ${positionLabel(index)} variable name`} placeholder="tier" onChange={(event) => {
              const entries = Object.entries(values); entries[index] = [event.target.value, value]; setValues(Object.fromEntries(entries));
            }} className={cn(INPUT, "font-mono text-xs")} />
            <input value={typeof value === "string" ? value : JSON.stringify(value)} aria-label={`Destination ${positionLabel(index)} variable value`} placeholder="premium" onChange={(event) => setValues({ ...values, [name]: event.target.value })} className={cn(INPUT, "font-mono text-xs")} />
            <button type="button" aria-label={`Delete ${name || "variable"}`} onClick={() => setValues(Object.fromEntries(Object.entries(values).filter((_, itemIndex) => itemIndex !== index)))} className="text-white/40 hover:text-red-300">×</button>
          </div>
        ))}
      </div>
    </div>
  );
}

function positionLabel(index: number) { return index + 1; }

const INPUT =
  "w-full rounded-md border border-[#2A2A2E] bg-[#111113] px-3 py-2 text-[13px] text-zinc-100 outline-none transition-colors placeholder:text-zinc-600 hover:border-[#35353B] focus:border-teal-500/60";
