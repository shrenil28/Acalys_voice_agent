"use client";

import { useState } from "react";
import Image from "next/image";
import { Handle, Position, type NodeProps, type Node } from "@xyflow/react";
import { Play, Plus, Shuffle, Trash2, User, Wrench } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatLatency, formatUsd, type SquadMemberEstimate } from "../squad-metrics";

/** A pipeline stage badge in the node's title row, e.g. the member's transcriber. */
export type NodeProviderBadge = {
  key: string;
  /** Section icon from the assistant editor's own icon set. */
  src: string;
  /** Names the concrete provider and model, so the badge is readable on hover. */
  title: string;
};

export type SquadMemberNodeData = {
  name: string;
  description: string;
  providers: NodeProviderBadge[];
  /** The member's non-handoff tools, shown as chips. */
  tools: { id: string; name: string }[];
  /** Ids matter here: two handoff tools can share the same name. */
  handoffTools: { id: string; name: string }[];
  selectedHandoffToolId: string | null;
  estimate: SquadMemberEstimate;
  isStart: boolean;
  onDelete: () => void;
  onAddHandoffTool: () => void;
  onSelectHandoffTool: (toolId: string) => void;
};

export type SquadMemberNodeType = Node<SquadMemberNodeData, "squadMember">;

const HANDLE_CLASS =
  "!h-3 !w-3 !rounded-full !border-2 !bg-neutral-900 !border-emerald-400 !min-w-0 !min-h-0";

export function SquadMemberNode({ data, selected }: NodeProps<SquadMemberNodeType>) {
  const [showCost, setShowCost] = useState(false);
  const [showLatency, setShowLatency] = useState(false);
  const { estimate } = data;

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
        className={cn(HANDLE_CLASS, "!left-0 !top-6 !-translate-x-1.5 !border-teal-500")}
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
          <span className="ml-2 flex shrink-0 items-center gap-1.5">
            {data.providers.map((p) => (
              <Image
                key={p.key}
                src={p.src}
                alt={p.title}
                title={p.title}
                width={16}
                height={16}
                className="h-4 w-4 opacity-70"
              />
            ))}
          </span>
        </div>

        <div className="-mx-3 px-3 pb-2 pt-2.5">
          <span className="text-xs font-medium leading-4 text-white/80">Description:</span>
          {data.description ? (
            <p className="mt-1.5 text-xs leading-4 text-white/60">{data.description}</p>
          ) : null}
        </div>

        <div className="-mx-3 border-t border-zinc-800/50 px-3 pb-2 pt-2.5">
          <span className="text-xs font-medium leading-4 text-white/80">Tools:</span>
          {data.tools.length > 0 ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {data.tools.map((tool) => (
                <span
                  key={tool.id}
                  title={tool.name}
                  className="flex h-6 max-w-[130px] items-center gap-1.5 rounded-[3px] border border-blue-500/40 bg-blue-500/10 px-2 text-[10px] font-semibold text-blue-300"
                >
                  <Wrench className="h-3 w-3 shrink-0" />
                  <span className="truncate">{tool.name}</span>
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <div className="-mx-3 border-t border-zinc-800/50 px-3 pb-2 pt-2.5">
          <div className="flex items-center justify-between text-xs leading-4 text-white/80">
            <span className="font-medium">Handoff Tools:</span>
            <button
              type="button"
              onClick={(event) => {
                // This control lives inside a React Flow node. Do not let its
                // click select the assistant and open the member inspector.
                event.stopPropagation();
                data.onAddHandoffTool();
              }}
              className="flex cursor-pointer items-center gap-1 rounded py-0.5 text-[10px] font-medium text-white/70 transition-colors hover:bg-teal-500/10 hover:text-teal-500"
            >
              <Plus className="h-2.5 w-2.5" />
              Add
            </button>
          </div>

          <div className="mt-1.5 flex flex-col gap-1.5">
            {data.handoffTools.length === 0 ? (
              // Still a connection source: a member with no handoff tool yet can be
              // wired up on the canvas, which is what creates its first one.
              <div className="relative flex h-6 items-center justify-center rounded-[3px] border border-dashed border-zinc-800/50 text-[10px] leading-[15px] text-white/40">
                No handoff tools configured
                <Handle
                  type="source"
                  id="default"
                  position={Position.Right}
                  className={cn(HANDLE_CLASS, "!-right-[22px] !top-1/2 !-translate-y-1/2")}
                />
              </div>
            ) : (
              data.handoffTools.map((tool) => (
                <div key={tool.id} className="relative">
                  <button
                    type="button"
                    onClick={(event) => {
                      // Open the handoff inspector without also firing the
                      // React Flow node click that selects the whole Assistant.
                      event.stopPropagation();
                      data.onSelectHandoffTool(tool.id);
                    }}
                    className={cn(
                      "flex h-6 w-full cursor-pointer items-center gap-2 rounded-[3px] border px-2 transition-colors",
                      data.selectedHandoffToolId === tool.id
                        ? "border-amber-400 bg-amber-500/20"
                        : "border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20",
                    )}
                  >
                    <Shuffle className="h-3 w-3 shrink-0 text-amber-400" />
                    <span className="flex-1 truncate text-center text-[10px] font-semibold text-amber-400">
                      {tool.name}
                    </span>
                  </button>
                  {/* One source per tool: which handoff an edge belongs to is the
                      routing decision, so it cannot be inferred from a shared handle. */}
                  <Handle
                    type="source"
                    id={tool.id}
                    position={Position.Right}
                    className={cn(HANDLE_CLASS, "!-right-[22px] !top-1/2 !-translate-y-1/2")}
                  />
                </div>
              ))
            )}
          </div>
        </div>

        <div className="-mx-3 -mb-3 mt-2">
          <div className="flex items-center justify-between border-t border-zinc-800 bg-zinc-900/30 px-4 py-2 text-xs leading-4">
            <MetricToggle
              label="Cost:"
              value={estimate.costLabel}
              open={showCost}
              onToggle={() => setShowCost((v) => !v)}
            />
            <MetricToggle
              label="Latency:"
              value={estimate.latencyLabel}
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
                  segments={estimate.segments.map((s) => ({
                    key: s.label,
                    percent: (s.usdPerMinute / estimate.totalUsdPerMinute) * 100,
                    className: s.className,
                    label: `${s.label}: ${formatUsd(s.usdPerMinute)}`,
                  }))}
                />
              ) : null}
              {showLatency ? (
                <BreakdownBar
                  segments={estimate.segments
                    // Hosting adds no conversational latency, so it would render as
                    // a zero-width slice with a "0ms" legend entry.
                    .filter((s) => s.latencyMs > 0)
                    .map((s) => ({
                      key: s.label,
                      percent: (s.latencyMs / estimate.totalLatencyMs) * 100,
                      className: s.className,
                      label: `${s.label}: ${formatLatency(s.latencyMs)}`,
                    }))}
                />
              ) : null}
              <p className="mt-2 text-[10px] leading-4 text-white/40">
                Estimated from this member&apos;s providers. Actual cost and latency are
                recorded per call.
              </p>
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
