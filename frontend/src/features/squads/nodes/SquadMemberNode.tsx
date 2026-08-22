"use client";

import { useState } from "react";
import { Handle, Position, type NodeProps, type Node } from "@xyflow/react";
import { Play, Plus, RotateCcw, Settings, Shuffle, Trash2, User } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  COST_BREAKDOWN,
  COST_LABEL,
  LATENCY_BREAKDOWN,
  LATENCY_LABEL,
  TOTAL_COST,
  TOTAL_LATENCY_MS,
} from "../squad-metrics";

export type SquadMemberNodeData = {
  name: string;
  description: string;
  /** Ids matter here: two handoff tools can share the same name. */
  handoffTools: { id: string; name: string }[];
  isStart: boolean;
  onDelete: () => void;
  onAddHandoffTool: () => void;
};

export type SquadMemberNodeType = Node<SquadMemberNodeData, "squadMember">;

export function SquadMemberNode({ data, selected }: NodeProps<SquadMemberNodeType>) {
  const [showCost, setShowCost] = useState(false);
  const [showLatency, setShowLatency] = useState(false);

  return (
    <div className="relative">
      {data.isStart ? (
        <div className="absolute -top-7 left-0 flex h-5 items-center gap-1 rounded-[3px] bg-blue-500 px-2 text-xs font-medium leading-3 text-white">
          <Play className="h-3 w-3 fill-current" />
          Start Node
        </div>
      ) : null}

      {/* Incoming handoffs land on the left edge, beside the title row. */}
      <Handle
        type="target"
        position={Position.Left}
        className="!left-0 !top-6 !h-3 !w-3 !-translate-x-1.5 !rounded-full !border-2 !border-teal-500 !bg-neutral-900"
      />

      <div
        className={cn(
          "w-80 rounded-xl border-2 bg-neutral-900 p-3 shadow-sm transition-colors",
          selected ? "border-teal-500" : "border-zinc-800",
        )}
      >
        <div className="-mx-3 mb-2 flex items-center gap-2 border-b border-zinc-800 px-3 pb-2">
          <span className="shrink-0 rounded-md bg-teal-500 p-1 text-neutral-950">
            <User className="h-5 w-5" />
          </span>
          <h3 className="min-h-0 flex-1 truncate text-sm font-medium leading-5 text-white">
            {data.name}
          </h3>
          <span className="ml-2 flex shrink-0 items-center gap-1.5 text-zinc-400">
            <RotateCcw className="h-4 w-4" />
            <Settings className="h-4 w-4" />
            <Shuffle className="h-4 w-4" />
          </span>
        </div>

        <div className="-mx-3 px-3 pb-2 pt-2.5">
          <span className="text-xs font-medium leading-4 text-white/80">Description:</span>
          <p className="mt-1.5 text-xs leading-4 text-white/60">{data.description}</p>
        </div>

        <div className="-mx-3 border-t border-zinc-800/50 px-3 pb-2 pt-2.5">
          <span className="text-xs font-medium leading-4 text-white/80">Tools:</span>
        </div>

        <div className="-mx-3 border-t border-zinc-800/50 px-3 pb-2 pt-2.5">
          <div className="flex items-center justify-between text-xs leading-4 text-white/80">
            <span className="font-medium">Handoff Tools:</span>
            <button
              type="button"
              onClick={data.onAddHandoffTool}
              className="flex cursor-pointer items-center gap-1 rounded py-0.5 text-[10px] font-medium text-white/70 transition-colors hover:bg-teal-500/10 hover:text-teal-500"
            >
              <Plus className="h-2.5 w-2.5" />
              Add
            </button>
          </div>

          <div className="mt-1.5 flex flex-col gap-1.5">
            {data.handoffTools.length === 0 ? (
              <div className="flex h-6 items-center justify-center rounded-[3px] border border-dashed border-zinc-800/50 text-[10px] leading-[15px] text-white/40">
                No handoff tools configured
              </div>
            ) : (
              data.handoffTools.map((tool) => (
                <div
                  key={tool.id}
                  className="flex h-6 items-center gap-2 rounded-[3px] border border-amber-500/40 bg-amber-500/10 px-2"
                >
                  <Shuffle className="h-3 w-3 shrink-0 text-amber-400" />
                  <span className="flex-1 truncate text-center text-[10px] font-semibold text-amber-400">
                    {tool.name}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Outgoing handoffs leave from the tool row on the right edge. */}
        <Handle
          type="source"
          position={Position.Right}
          className="!right-0 !top-[68%] !h-3 !w-3 !translate-x-1.5 !rounded-full !border-2 !border-emerald-400 !bg-neutral-900"
        />

        <div className="-mx-3 -mb-3 mt-2">
          <div className="flex items-center justify-between border-t border-zinc-800 bg-zinc-900/30 px-4 py-2 text-xs leading-4">
            <MetricToggle
              label="Cost:"
              value={COST_LABEL}
              open={showCost}
              onToggle={() => setShowCost((v) => !v)}
            />
            <MetricToggle
              label="Latency:"
              value={LATENCY_LABEL}
              open={showLatency}
              onToggle={() => setShowLatency((v) => !v)}
            />
          </div>

          <div
            className={cn(
              "overflow-hidden transition-[max-height] duration-200",
              showCost || showLatency ? "max-h-64" : "max-h-0",
            )}
          >
            <div className="rounded-b-xl border-t border-zinc-800 px-4 py-3">
              {showCost ? (
                <BreakdownBar
                  segments={COST_BREAKDOWN.map((s) => ({
                    key: s.label,
                    percent: (s.amount / TOTAL_COST) * 100,
                    className: s.className,
                    label: `${s.label}: $${s.amount.toFixed(2)}`,
                  }))}
                />
              ) : null}
              {showLatency ? (
                <BreakdownBar
                  segments={LATENCY_BREAKDOWN.map((s) => ({
                    key: s.label,
                    percent: (s.ms / TOTAL_LATENCY_MS) * 100,
                    className: s.className,
                    label: `${s.label}: ${s.ms}ms`,
                  }))}
                />
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {selected ? (
        <button
          type="button"
          aria-label={`Delete ${data.name}`}
          onClick={data.onDelete}
          className="absolute -right-12 top-1/2 flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md border border-zinc-800 bg-neutral-900 text-zinc-400 transition-colors hover:border-red-500/40 hover:text-red-400"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      ) : null}
    </div>
  );
}

function MetricToggle({
  label,
  value,
  open,
  onToggle,
}: {
  label: string;
  value: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="flex cursor-pointer items-center gap-1 text-white transition-colors hover:text-teal-400"
    >
      <span className="font-medium text-zinc-400">{label}</span>
      <span>{value}</span>
      <span className={cn("ml-1 text-zinc-400 transition-transform", open && "rotate-90")}>▶</span>
    </button>
  );
}

function BreakdownBar({
  segments,
}: {
  segments: { key: string; percent: number; className: string; label: string }[];
}) {
  return (
    <>
      <div className="mb-3 flex h-1.5 w-full overflow-hidden rounded-md bg-zinc-900">
        {segments.map((s) => (
          <div
            key={s.key}
            title={`${s.label} (${Math.round(s.percent)}%)`}
            style={{ width: `${s.percent}%` }}
            className={s.className}
          />
        ))}
      </div>
      <div className="grid grid-cols-2 gap-1">
        {segments.map((s) => (
          <span key={s.key} className="flex items-center gap-1.5 text-[10px] text-white/60">
            <span className={cn("h-1.5 w-1.5 rounded-full", s.className)} />
            {s.label}
          </span>
        ))}
      </div>
    </>
  );
}
