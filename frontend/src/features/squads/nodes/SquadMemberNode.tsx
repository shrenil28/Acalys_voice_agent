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
  "!h-3 !w-3 !rounded-full !border-2 !bg-neutral-900 !border-teal-400 !min-w-0 !min-h-0 shadow-[0_0_0_3px_rgba(20,184,166,0.10)] transition-shadow hover:shadow-[0_0_0_5px_rgba(20,184,166,0.18)]";
// Handoff rows end 14px inside the card. Extending the handle by its 6px radius
// plus that inset keeps its centre exactly on the card edge, so the wire does
// not appear to stop in mid-air beside the node.
const SOURCE_HANDLE_CLASS = "!-right-5 !top-1/2 !-translate-y-1/2";

export function SquadMemberNode({ data, selected }: NodeProps<SquadMemberNodeType>) {
  const [showCost, setShowCost] = useState(false);
  const [showLatency, setShowLatency] = useState(false);
  const { estimate } = data;

  return (
    <div className="relative">
      {data.isStart ? (
        <div className="absolute -top-8 left-0 flex h-6 items-center gap-1.5 rounded-md border border-blue-400/20 bg-blue-500/15 px-2.5 text-[10px] font-semibold uppercase tracking-wide text-blue-300 shadow-sm backdrop-blur-sm">
          <Play className="h-3 w-3 fill-current" />
          Entry point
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
          "w-80 rounded-xl border bg-neutral-900/95 shadow-[0_16px_40px_rgba(0,0,0,0.28)] transition-[border-color,box-shadow,transform]",
          selected
            ? "border-teal-500 shadow-[0_0_0_1px_rgba(20,184,166,0.2),0_18px_45px_rgba(0,0,0,0.36)]"
            : "border-zinc-800 hover:border-zinc-700",
        )}
      >
        <div className="flex min-h-12 items-center gap-2.5 border-b border-zinc-800 bg-white/[0.015] px-3.5 py-2.5">
          <span className="shrink-0 rounded-lg bg-teal-500 p-1.5 text-neutral-950 shadow-[0_0_18px_rgba(20,184,166,0.16)]">
            <User className="h-4 w-4" />
          </span>
          <span className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold leading-5 text-white">{data.name}</h3>
            <span className="block text-[10px] leading-3 text-zinc-500">Squad assistant</span>
          </span>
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

        <div className="px-3.5 py-3">
          <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-zinc-500">Description</span>
          {data.description ? (
            <p className="mt-1.5 line-clamp-2 text-xs leading-4 text-zinc-300">{data.description}</p>
          ) : (
            <p className="mt-1.5 text-xs italic leading-4 text-zinc-600">No description provided</p>
          )}
        </div>

        <div className="border-t border-zinc-800/70 px-3.5 py-3">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-zinc-500">Tools</span>
            <span className="text-[10px] tabular-nums text-zinc-600">{data.tools.length}</span>
          </div>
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
          ) : (
            <p className="mt-1.5 text-[11px] text-zinc-600">No assistant tools</p>
          )}
        </div>

        <div className="border-t border-zinc-800/70 px-3.5 py-3">
          <div className="flex items-center justify-between text-xs leading-4 text-white/80">
            <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-zinc-500">Handoff tools</span>
            <button
              type="button"
              onClick={(event) => {
                // This control lives inside a React Flow node. Do not let its
                // click select the assistant and open the member inspector.
                event.stopPropagation();
                data.onAddHandoffTool();
              }}
              className="nodrag flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-[10px] font-semibold text-teal-400 transition-colors hover:bg-teal-500/10 hover:text-teal-300"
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
                  className={cn(HANDLE_CLASS, SOURCE_HANDLE_CLASS)}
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
                    className={cn(HANDLE_CLASS, SOURCE_HANDLE_CLASS)}
                  />
                </div>
              ))
            )}
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between border-t border-zinc-800 bg-black/15 px-3.5 py-2.5 text-xs leading-4">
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
