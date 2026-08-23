"use client";

/**
 * "Eval Run Details" — the side panel behind the runs table's View Details
 * action: the run's status summary, then the conversation it replayed with the
 * verdict on each graded turn.
 */

import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatLogTime } from "../logs/log-cells";
import type { EvalRun } from "@/features/evals/use-evals";
import { TURN_ROLE_LABEL, type EvalTurnRole } from "@/types/acalys-eval";

const ROLE_PILL: Record<EvalTurnRole, string> = {
  user: "bg-blue-500/10 text-blue-400",
  assistant: "bg-green-500/10 text-green-400",
  tool: "bg-orange-500/10 text-orange-400",
};

export function RunStatusChip({ status }: { status: EvalRun["status"] }) {
  return (
    <span
      className={cn(
        "inline-block rounded-full px-2 py-0.5 text-xs",
        status === "Passed"
          ? "bg-emerald-500/10 text-emerald-300"
          : status === "Failed"
            ? "bg-rose-500/10 text-rose-300"
            : "bg-amber-500/10 text-amber-300",
      )}
    >
      {status === "Running" ? "Running..." : status}
    </span>
  );
}

/** `< 1s` while a run is still settling, seconds once it has finished. */
export function formatRunDuration(run: EvalRun): string {
  if (run.status === "Running" || run.durationMs < 1000) return "< 1s";
  return `${(run.durationMs / 1000).toFixed(1)}s`;
}

export function EvalRunDetailsPanel({ run, onClose }: { run: EvalRun; onClose: () => void }) {
  const verdict = (turnId: string) => run.results.find((result) => result.turnId === turnId);

  return (
    <>
      <div
        aria-hidden
        onClick={onClose}
        className="scrim-fade-in fixed inset-0 z-[80] bg-black/60 backdrop-blur-sm"
      />
      <aside
        role="dialog"
        aria-label="Eval Run Details"
        className="panel-slide-in fixed right-0 top-0 z-[90] flex h-full w-[560px] max-w-[92vw] flex-col border-l border-zinc-800 bg-neutral-900"
      >
        <div className="flex items-start justify-between gap-4 p-6 pb-4">
          <div>
            <h2 className="text-2xl font-semibold">Eval Run Details</h2>
            <p className="mt-1 text-sm text-white/50">
              View the conversation transcript and evaluation results
            </p>
          </div>
          <button
            type="button"
            aria-label="Close panel"
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/70 transition-colors hover:bg-zinc-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="px-6">
          <dl className="rounded-lg border border-zinc-800 bg-black/20 px-4 py-3 text-sm">
            <div className="flex items-center justify-between py-1">
              <dt className="text-white/70">Status</dt>
              <dd>
                <RunStatusChip status={run.status} />
              </dd>
            </div>
            <div className="flex items-center justify-between py-1">
              <dt className="text-white/70">Duration</dt>
              <dd className="font-mono tabular-nums text-white/90">{formatRunDuration(run)}</dd>
            </div>
            <div className="flex items-center justify-between py-1">
              <dt className="text-white/70">Started At</dt>
              <dd className="text-white/90">{formatLogTime(run.runAt)}</dd>
            </div>
            {run.results.length > 0 ? (
              <div className="flex items-center justify-between py-1">
                <dt className="text-white/70">Graded turns passed</dt>
                <dd className="font-mono tabular-nums text-white/90">
                  {run.results.filter((r) => r.passed).length}/{run.results.length}
                </dd>
              </div>
            ) : null}
          </dl>
        </div>

        <div className="mt-5 flex min-h-0 flex-1 flex-col px-6 pb-6">
          <h3 className="mb-3 font-semibold">Conversation Transcript</h3>

          {run.transcript.length === 0 ? (
            <p className="text-sm text-white/45">This run recorded no turns.</p>
          ) : (
            <ul className="hide-scrollbar min-h-0 flex-1 space-y-2 overflow-y-auto">
              {run.transcript.map((line, index) => {
                const result = line.graded ? verdict(line.turnId) : undefined;
                return (
                  <li key={line.turnId} className="rounded-lg border border-zinc-800 bg-black/20">
                    <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2">
                      <span className="flex items-center gap-2">
                        <span
                          className={cn(
                            "rounded-md px-2 py-0.5 text-[11px] font-medium",
                            ROLE_PILL[line.role],
                          )}
                        >
                          {TURN_ROLE_LABEL[line.role]}
                        </span>
                        {line.approach ? (
                          <span className="text-[11px] text-white/45">{line.approach}</span>
                        ) : null}
                      </span>
                      <span className="flex items-center gap-2">
                        {result ? (
                          <span
                            className={cn(
                              "rounded-full px-2 py-0.5 text-[11px]",
                              result.passed
                                ? "bg-emerald-500/10 text-emerald-300"
                                : "bg-rose-500/10 text-rose-300",
                            )}
                          >
                            {result.passed ? "Passed" : "Failed"}
                          </span>
                        ) : line.graded ? (
                          <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-300">
                            Pending
                          </span>
                        ) : null}
                        <span className="text-[11px] text-white/40">Turn {index}</span>
                      </span>
                    </div>
                    <p className="whitespace-pre-wrap px-3 py-2 text-sm leading-5 text-white/80">
                      {line.content.trim() === "" ? "—" : line.content}
                    </p>
                    {result ? <p className="px-3 pb-2 text-xs text-white/40">{result.note}</p> : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>
    </>
  );
}
