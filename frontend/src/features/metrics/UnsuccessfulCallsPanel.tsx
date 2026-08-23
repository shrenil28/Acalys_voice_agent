"use client";

/**
 * The failed-call feed.
 *
 * The chart panels answer "how many"; this one answers "which ones", so it is
 * built as a scannable list: what went wrong first, who it happened to second,
 * and the cost of the attempt on the right. Each row copies its call id, which
 * is the first thing anyone needs when chasing a failure in the logs.
 */

import { useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Check, Copy, MicOff, PhoneMissed, ServerCrash, Timer, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import type { UnsuccessfulCall } from "./metrics-aggregate";
import { formatCurrency, formatDateTime, formatDuration, humanizeReason } from "./metrics-aggregate";

type Severity = "error" | "warning";

/** Icon + tone per failure kind, so the list is readable without reading it. */
function classify(reason: string): { icon: typeof TriangleAlert; severity: Severity } {
  if (reason === "customer-did-not-answer") return { icon: PhoneMissed, severity: "warning" };
  if (reason === "silence-timed-out") return { icon: MicOff, severity: "warning" };
  if (reason === "exceeded-max-duration") return { icon: Timer, severity: "warning" };
  if (reason.includes("pipeline-error")) return { icon: ServerCrash, severity: "error" };
  return { icon: TriangleAlert, severity: "error" };
}

const TONE: Record<Severity, { wrap: string; icon: string }> = {
  error: { wrap: "bg-rose-500/10 ring-1 ring-inset ring-rose-500/20", icon: "text-rose-400" },
  warning: { wrap: "bg-amber-500/10 ring-1 ring-inset ring-amber-500/20", icon: "text-amber-400" },
};

function FailureRow({ call }: { call: UnsuccessfulCall }) {
  const [copied, setCopied] = useState(false);
  const { icon: Icon, severity } = classify(call.endedReason);
  const tone = TONE[severity];

  const copyId = () => {
    navigator.clipboard?.writeText(call.id);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  return (
    <li className="group relative flex items-center gap-3 rounded-lg px-2 py-2.5 transition-colors hover:bg-white/[0.03]">
      <span className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-lg", tone.wrap)}>
        <Icon className={cn("h-4 w-4", tone.icon)} />
      </span>

      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-white/90" title={call.endedReason}>
          {humanizeReason(call.endedReason)}
        </p>
        <p className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-white/40">
          <span className="truncate text-white/55">{call.assistantName}</span>
          <span aria-hidden className="text-white/20">
            ·
          </span>
          <span className="truncate font-mono tabular-nums">{call.customer}</span>
          <span aria-hidden className="text-white/20">
            ·
          </span>
          <span className="shrink-0 whitespace-nowrap">{formatDateTime(call.startedAt)}</span>
        </p>
      </div>

      <div className="shrink-0 text-right">
        <p className="font-mono text-xs tabular-nums text-white/75">{formatDuration(call.durationSec)}</p>
        <p className="mt-0.5 font-mono text-xs tabular-nums text-white/40">{formatCurrency(call.cost)}</p>
      </div>

      {/* Reveals on hover, stays reachable by keyboard. */}
      <button
        type="button"
        onClick={copyId}
        aria-label={`Copy call id ${call.id}`}
        title={copied ? "Copied" : call.id}
        className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 opacity-0 transition-all hover:bg-white/10 hover:text-white focus-visible:opacity-100 group-hover:opacity-100"
      >
        {copied ? <Check className="h-3.5 w-3.5 text-teal-400" /> : <Copy className="h-3.5 w-3.5" />}
      </button>
    </li>
  );
}

/** Count + share chip shown next to the panel title. */
export function FailureSummaryChip({ failures, total }: { failures: number; total: number }) {
  if (total === 0) return null;
  const rate = (failures / total) * 100;
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium",
        failures === 0 ? "bg-emerald-500/10 text-emerald-300" : "bg-rose-500/10 text-rose-300",
      )}
    >
      <span className="font-mono tabular-nums">{failures}</span>
      failed
      <span className="text-white/30">·</span>
      <span className="font-mono tabular-nums">{rate.toFixed(1)}%</span>
    </span>
  );
}

export function UnsuccessfulCallsList({ calls }: { calls: UnsuccessfulCall[] }) {
  if (calls.length === 0) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center text-center">
        <span className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/10 ring-1 ring-inset ring-emerald-500/20">
          <Check className="h-6 w-6 text-emerald-400" />
        </span>
        <p className="text-base font-semibold text-white/80">No unsuccessful calls</p>
        <p className="mt-1 max-w-[240px] text-sm text-white/40">
          Every call in this period completed without a failure.
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <ul className="hide-scrollbar -mx-2 flex-1 divide-y divide-zinc-800/50 overflow-y-auto">
        {calls.map((call) => (
          <FailureRow key={call.id} call={call} />
        ))}
      </ul>
      <Link
        href="/logs"
        className="mt-2 flex shrink-0 items-center justify-center gap-1 border-t border-zinc-800/60 pt-3 text-xs font-medium text-white/50 transition-colors hover:text-white"
      >
        View all in Logs
        <ArrowUpRight className="h-3.5 w-3.5" />
      </Link>
    </div>
  );
}
