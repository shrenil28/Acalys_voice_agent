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
  /**
   * Ids matter here: two handoff tools can share the same name.
   *
   * `destinations` is what each tool routes to. One tool is ONE function the model can call, so
   * a second wire from the same handle adds a destination rather than a tool -- and without the
   * count and the list, a tool wired to three members is indistinguishable from one wired to
   * nothing.
   */
  handoffTools: { id: string; name: string; destinations: { id: string; label: string; description: string }[] }[];
  selectedHandoffToolId: string | null;
  estimate: SquadMemberEstimate;
  isStart: boolean;
  onDelete: () => void;
  onAddHandoffTool: () => void;
  onSelectHandoffTool: (toolId: string) => void;
};

export type SquadMemberNodeType = Node<SquadMemberNodeData, "squadMember">;

/**
 * The node's visual system, in one place.
 *
 * The canvas previously carried five accent hues at once -- teal handles, amber handoff rows,
 * blue tool chips, an emerald avatar, red delete -- each on its own tinted fill. Nothing could
 * recede, so nothing read as more important than anything else.
 *
 * One accent survives: teal, and only on the things that carry a call -- the wire, the sockets
 * it leaves from, and the entry point. Everything else is graphite, separated by hairlines
 * rather than by colour. The graph reads as a schematic instead of a dashboard.
 */
const SURFACE = "bg-[#141416]";
const HAIRLINE = "border-[#242427]";
/** The structural layer: labels, counts, money, time. Data, set as data. */
const META = "font-mono text-[10px] uppercase tracking-[0.06em] text-zinc-500";

const HANDLE_CLASS =
  "!h-2.5 !w-2.5 !rounded-full !border !bg-[#0A0A0B] !border-[#3A3A42] !min-w-0 !min-h-0 transition-colors group-hover/node:!border-teal-500/70 hover:!border-teal-400 hover:!bg-teal-400/25";
// Handoff rows end 16px inside the card (`px-4`). Offsetting the handle by that inset plus its
// own 5px radius puts its CENTRE exactly on the card edge, so the wire meets the node instead
// of stopping in mid-air beside it. Both numbers have to move together if the padding changes.
const SOURCE_HANDLE_CLASS = "!-right-[21px] !top-1/2 !-translate-y-1/2";

export function SquadMemberNode({ data, selected }: NodeProps<SquadMemberNodeType>) {
  const [showCost, setShowCost] = useState(false);
  const [showLatency, setShowLatency] = useState(false);
  const { estimate } = data;

  return (
    <div className="group/node relative">
      {data.isStart ? (
        // Where the call begins. Marked, not badged: a filled blue capsule sat louder than the
        // member it belonged to, and it labels one node out of many.
        <div className="absolute -top-7 left-0 flex items-center gap-1.5">
          <Play className="h-2.5 w-2.5 fill-teal-400 text-teal-400" />
          <span className={cn(META, "text-teal-400/80")}>Entry point</span>
        </div>
      ) : null}

      {/* Incoming handoffs land on the left edge, beside the title row. */}
      <Handle
        type="target"
        position={Position.Left}
        className={cn(HANDLE_CLASS, "!left-0 !top-[26px] !-translate-x-1/2 !-translate-y-1/2")}
      />

      <div
        className={cn(
          // No `overflow-hidden`: the source handles are positioned outside this box on
          // purpose, and clipping the card clips them away entirely. The bottom corners are
          // rounded on whichever child ends the card instead.
          "w-[360px] rounded-xl border shadow-[0_20px_50px_-12px_rgba(0,0,0,0.7)] transition-[border-color,box-shadow]",
          SURFACE,
          // Selection is a single hairline turning teal. The old treatment added a glow ring
          // and a lifted shadow, which on a multi-selection lit the whole canvas up.
          selected ? "border-teal-500/70" : cn(HAIRLINE, "hover:border-[#33333A]"),
        )}
      >
        <div className={cn("flex min-h-[52px] items-center gap-3 border-b px-4 py-3", HAIRLINE)}>
          {/* The avatar was a filled teal tile -- the loudest thing on the card, repeated on
              every node, carrying no information. It marks a member; graphite is enough. */}
          <span className="shrink-0 rounded-md border border-[#2A2A2E] bg-[#1B1B1E] p-1.5 text-zinc-400">
            <User className="h-3.5 w-3.5" />
          </span>
          <span className="min-w-0 flex-1">
            <h3 className="truncate text-[14px] font-medium leading-5 tracking-[-0.01em] text-zinc-100">
              {data.name}
            </h3>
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
                // Provider marks are the one place a foreign colour is legitimate: it is the
                // vendor's own. Held back so they read as marks, not as status.
                className="h-4 w-4 opacity-45 transition-opacity hover:opacity-100"
              />
            ))}
          </span>
        </div>

        {/* An empty description is an invitation, not a defect: it says what to do, in the
            interface's voice, instead of reporting an absence back at the user. */}
        <div className="px-4 py-3">
          <span className={META}>Description</span>
          <p
            className={cn(
              "mt-1.5 line-clamp-2 text-[13px] leading-5",
              data.description ? "text-zinc-300" : "text-zinc-600",
            )}
          >
            {data.description || "Describe what this member handles"}
          </p>
        </div>

        <div className={cn("border-t px-4 py-3", HAIRLINE)}>
          <div className="flex items-center justify-between">
            <span className={META}>Tools</span>
            <span className={cn(META, "tabular-nums")}>{data.tools.length}</span>
          </div>
          {data.tools.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {data.tools.map((tool) => (
                <span
                  key={tool.id}
                  title={tool.name}
                  // A tool the member simply has. It is not a routing decision and does not
                  // earn a hue of its own -- the blue capsule competed with the handoff rows,
                  // which are the only thing on this card the graph actually depends on.
                  className="flex h-6 max-w-[150px] items-center gap-1.5 rounded border border-[#2A2A2E] bg-[#1B1B1E] px-2 font-mono text-[11px] text-zinc-400"
                >
                  <Wrench className="h-3 w-3 shrink-0 text-zinc-500" />
                  <span className="truncate">{tool.name}</span>
                </span>
              ))}
            </div>
          ) : (
            <p className="mt-2 text-[12px] text-zinc-600">None</p>
          )}
        </div>

        <div className={cn("border-t px-4 py-3", HAIRLINE)}>
          <div className="flex items-center justify-between">
            <span className={META}>Handoff</span>
            <button
              type="button"
              onClick={(event) => {
                // This control lives inside a React Flow node. Do not let its
                // click select the assistant and open the member inspector.
                event.stopPropagation();
                data.onAddHandoffTool();
              }}
              className="nodrag -mr-1 flex cursor-pointer items-center gap-1 rounded px-1.5 py-1 font-mono text-[10px] uppercase tracking-[0.06em] text-zinc-500 transition-colors hover:bg-white/[0.04] hover:text-teal-400"
            >
              <Plus className="h-2.5 w-2.5" />
              Add
            </button>
          </div>

          <div className="mt-1.5 flex flex-col gap-1.5">
            {data.handoffTools.length === 0 ? (
              // Still a connection source: a member with no handoff tool yet can be
              // wired up on the canvas, which is what creates its first one.
              <div className="relative flex h-8 items-center justify-center rounded border border-dashed border-[#2A2A2E] text-[12px] text-zinc-600">
                Drag from the socket to connect
                <Handle
                  type="source"
                  id="default"
                  position={Position.Right}
                  className={cn(HANDLE_CLASS, SOURCE_HANDLE_CLASS)}
                />
              </div>
            ) : (
              data.handoffTools.map((tool) => (
                <div key={tool.id} className="group/tool relative">
                  <button
                    type="button"
                    onClick={(event) => {
                      // Open the handoff inspector without also firing the
                      // React Flow node click that selects the whole Assistant.
                      event.stopPropagation();
                      data.onSelectHandoffTool(tool.id);
                    }}
                    /**
                     * The patch point.
                     *
                     * A handoff row is where a wire physically leaves this member, and the
                     * rule on its right edge runs into the socket that carries it. The amber
                     * capsule it replaces sat beside an unrelated floating dot, so the one
                     * relationship that matters on this card -- this row owns that wire -- was
                     * the one thing the card never showed.
                     */
                    className={cn(
                      "flex h-8 w-full cursor-pointer items-center gap-2 rounded rounded-r-none border border-r-2 pl-2 pr-2.5 text-left transition-colors",
                      data.selectedHandoffToolId === tool.id
                        ? "border-[#2E2E33] border-r-teal-400 bg-[#1F1F23]"
                        : "border-[#26262A] border-r-teal-500/40 bg-[#1B1B1E] hover:border-r-teal-400/70 hover:bg-[#212125]",
                    )}
                  >
                    <Shuffle
                      className={cn(
                        "h-3 w-3 shrink-0 transition-colors",
                        data.selectedHandoffToolId === tool.id ? "text-teal-400" : "text-zinc-500",
                      )}
                    />
                    <span
                      className={cn(
                        "min-w-0 flex-1 truncate font-mono text-[11px]",
                        data.selectedHandoffToolId === tool.id ? "text-zinc-100" : "text-zinc-300",
                      )}
                    >
                      {tool.name}
                    </span>
                    {tool.destinations.length > 0 ? (
                      // How many members this one function can reach. Plain, because it is a
                      // count, and the number is the whole message.
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-zinc-500">
                        {tool.destinations.length}
                      </span>
                    ) : null}
                  </button>

                  {/* Where this tool actually routes. Rendered on hover rather than always,
                      because a member with several tools would otherwise be taller than the
                      graph it sits in. */}
                  {tool.destinations.length > 0 ? (
                    <div className="pointer-events-none absolute bottom-full left-2 z-30 mb-1.5 hidden w-max max-w-[300px] rounded-lg border border-[#2E2E33] bg-[#1B1B1E] py-1.5 shadow-[0_16px_36px_-8px_rgba(0,0,0,0.8)] group-hover/tool:block">
                      {tool.destinations.map((destination) => (
                        <p
                          key={destination.id}
                          className="flex items-baseline gap-2 px-3 py-1 text-[12px] leading-5"
                        >
                          <span className="truncate text-zinc-200">{destination.label}</span>
                          <span className="truncate text-zinc-500">
                            {destination.description || "No description"}
                          </span>
                        </p>
                      ))}
                    </div>
                  ) : null}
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
          <div
            className={cn(
              "flex items-center justify-between border-t bg-black/20 px-4 py-2.5",
              HAIRLINE,
              // Whichever element ends the card carries its rounding.
              !(showCost || showLatency) && "rounded-b-xl",
            )}
          >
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
            <div className={cn("rounded-b-xl border-t px-4 py-3", HAIRLINE)}>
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
              <p className="mt-2.5 text-[11px] leading-4 text-zinc-500">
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
          className="absolute -right-12 top-1/2 flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md border border-[#26262A] bg-[#141416] text-zinc-500 transition-colors hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-400"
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
      className="flex cursor-pointer items-center gap-1.5 transition-colors hover:text-zinc-100"
    >
      <span className={META}>{label}</span>
      <span className="font-mono text-[11px] tabular-nums text-zinc-300">{value}</span>
      <span
        className={cn(
          "text-[8px] text-zinc-600 transition-transform",
          open && "rotate-90",
        )}
      >
        ▶
      </span>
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
      <div className="mb-3 flex h-1 w-full overflow-hidden rounded-full bg-[#1B1B1E]">
        {segments.map((s) => (
          <div
            key={s.key}
            title={`${s.label} (${Math.round(s.percent)}%)`}
            style={{ width: `${s.percent}%` }}
            className={cn(s.className, "opacity-70")}
          />
        ))}
      </div>
      <div className="grid grid-cols-2 gap-1">
        {segments.map((s) => (
          <span key={s.key} className="flex items-center gap-1.5 font-mono text-[10px] tabular-nums text-zinc-400">
            <span className={cn("h-1.5 w-1.5 rounded-full opacity-70", s.className)} />
            {s.label}
          </span>
        ))}
      </div>
    </>
  );
}
