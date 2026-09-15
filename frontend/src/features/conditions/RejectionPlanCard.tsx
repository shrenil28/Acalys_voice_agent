"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import { Dropdown, Toggle } from "../assistants/panel-primitives";
import { ToolCard } from "../tools/ToolCard";
import { TextArea } from "../tools/tool-form";
import type { AcalysTool, RejectionPlan } from "@/types/acalys-tool";
import { ConditionTreeBuilder } from "./ConditionTreeBuilder";
import {
  EMPTY_REJECTION_PLAN,
  exportRejectionPlan,
  importRejectionPlan,
  newRegexCondition,
  rejectionPlanIssue,
} from "./condition-tree";

/**
 * A Tool's rejection plan (owner decisions, 15 September 2026): conditions that refuse a call before it
 * does anything. The model is told the call was rejected, and the message is spoken when one is set.
 *
 * The tree is edited as a local draft and saved only once the server would accept it, so an unfinished
 * pattern never fails the whole Tool's autosave. The JSON tab reads and writes the same tree.
 */
export function RejectionPlanCard({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  const saved = tool.rejectionPlan ?? EMPTY_REJECTION_PLAN;
  const [draft, setDraft] = useState<RejectionPlan>(saved);
  const [mode, setMode] = useState<"visual" | "json">("visual");
  const [json, setJson] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [committedKey, setCommittedKey] = useState(() => JSON.stringify(saved));

  // A plan that changed elsewhere (another tab's save, a version restore) replaces the draft; the draft's
  // own commits come back as the same value and change nothing. Adjusted during render, not in an effect.
  const incomingKey = JSON.stringify(saved);
  if (incomingKey !== committedKey) {
    setCommittedKey(incomingKey);
    setDraft(saved);
  }

  const issue = rejectionPlanIssue(draft);

  const edit = (next: RejectionPlan) => {
    setDraft(next);
    if (rejectionPlanIssue(next)) return;
    // Off with nothing authored is no plan at all, so the Tool carries none. Null, not undefined: an
    // undefined field is dropped from the update and the saved plan would survive.
    const committed = next.mode === "never" && !next.message ? null : next;
    setCommittedKey(JSON.stringify(committed ?? EMPTY_REJECTION_PLAN));
    onChange({ rejectionPlan: committed });
  };

  const enabled = draft.mode === "on-condition";

  return (
    <ToolCard
      title="Rejection Plan"
      description="Refuse a call of this tool before it does anything, based on the conversation. The model is told the call was rejected."
    >
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-white">Reject calls when conditions match</p>
            <p className="mt-1 text-xs text-white/40">Nothing is sent, accepted or left on a mailbox when a call is rejected.</p>
          </div>
          <Toggle
            on={enabled}
            onChange={(on) => edit(on
              ? { ...draft, mode: "on-condition", conditions: draft.conditions.length ? draft.conditions : [newRegexCondition()] }
              : { ...draft, mode: "never", conditions: [] })}
            label="Reject calls when conditions match"
          />
        </div>

        {enabled ? (
          <>
            <div className="inline-flex rounded-md border border-zinc-800 bg-neutral-900 p-0.5">
              {(["visual", "json"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    if (m === "json") setJson(exportRejectionPlan(draft));
                    setJsonError(null);
                    setMode(m);
                  }}
                  className={cn(
                    "cursor-pointer rounded px-6 py-1.5 text-sm font-medium transition-colors",
                    mode === m ? "bg-zinc-800 text-teal-400" : "text-white/60 hover:text-white",
                  )}
                >
                  {m === "json" ? "JSON" : "Visual"}
                </button>
              ))}
            </div>

            {mode === "visual" ? (
              <>
                <div className="max-w-xs">
                  <Dropdown
                    value={draft.operator}
                    options={[
                      { value: "and", label: "Reject when ALL match" },
                      { value: "or", label: "Reject when ANY matches" },
                    ]}
                    onChange={(operator) => edit({ ...draft, operator: operator as "and" | "or" })}
                    ariaLabel="How conditions combine"
                  />
                </div>
                <ConditionTreeBuilder conditions={draft.conditions} onChange={(conditions) => edit({ ...draft, conditions })} />
                <div>
                  <p className="text-sm font-medium text-white">Message</p>
                  <p className="mb-1.5 mt-1 text-xs text-white/40">Spoken to the caller when a call is rejected. Optional; supports Liquid variables.</p>
                  <TextArea
                    value={draft.message}
                    onChange={(message) => edit({ ...draft, message })}
                    placeholder="I'm not able to do that just yet."
                    ariaLabel="Rejection message"
                    rows={2}
                  />
                </div>
                {issue ? (
                  <p role="status" className="text-xs text-amber-300">Not saved yet: {issue}</p>
                ) : null}
              </>
            ) : (
              <div className="space-y-3">
                <textarea
                  value={json}
                  onChange={(e) => {
                    setJson(e.target.value);
                    setJsonError(null);
                  }}
                  spellCheck={false}
                  aria-label="Rejection plan JSON"
                  rows={14}
                  className="w-full rounded-md border border-zinc-800 bg-black/40 p-3 font-mono text-xs leading-5 text-teal-100/90 outline-none focus:border-teal-500/60"
                />
                {jsonError ? <p className="text-xs text-red-400">{jsonError}</p> : null}
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setJson(exportRejectionPlan(draft));
                      setJsonError(null);
                    }}
                    className="cursor-pointer rounded-md px-3 py-1.5 text-sm text-white/70 transition-colors hover:bg-white/5 hover:text-white"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const imported = importRejectionPlan(json);
                      if (!imported.ok) {
                        setJsonError(imported.error);
                        return;
                      }
                      edit(imported.plan);
                      setMode("visual");
                    }}
                    className="cursor-pointer rounded-md bg-teal-600 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-teal-500"
                  >
                    Apply
                  </button>
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
    </ToolCard>
  );
}
