"use client";

/**
 * The furniture around a plot: legend, hover tooltip, and the empty state that
 * replaces a chart when the current filters select nothing.
 */

import { useState, type RefObject } from "react";
import { cn } from "@/lib/utils";
import type { ChartColor } from "./chart-theme";

/* ------------------------------------------------------------------ */
/* Legend                                                              */

export type LegendItem = { key: string; label: string; color: ChartColor };

/**
 * Series key. The chart measures this block and pushes its plot down by that
 * height, so a legend that wraps onto three rows never sits on the data.
 * Series names can be long (`call.in-progress.error-…`) and truncate.
 */
export function ChartLegend({
  items,
  onToggle,
  hidden,
}: {
  items: LegendItem[];
  /** Optional click-to-mute behaviour. */
  onToggle?: (key: string) => void;
  hidden?: Set<string>;
}) {
  if (items.length === 0) return null;

  return (
    <ul
      className={cn(
        "flex list-none flex-wrap justify-end gap-x-3 gap-y-1 text-[11px]",
        onToggle ? "" : "pointer-events-none",
      )}
    >
      {items.map((item) => {
        const muted = hidden?.has(item.key) ?? false;
        return (
          <li key={item.key} className="max-w-[190px]">
            <button
              type="button"
              disabled={!onToggle}
              onClick={() => onToggle?.(item.key)}
              className={cn(
                "flex max-w-[190px] items-center gap-1 transition-opacity",
                onToggle ? "cursor-pointer hover:opacity-100" : "cursor-default",
                muted ? "opacity-40" : "opacity-100",
              )}
            >
              <span
                aria-hidden
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ background: `linear-gradient(180deg, ${item.color.from}d1, ${item.color.to}94)` }}
              />
              <span className="truncate text-xs text-white/60">{item.label}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/* ------------------------------------------------------------------ */
/* Tooltip                                                             */

export type TooltipRow = { key: string; label: string; value: string; color: ChartColor };

/**
 * Follows the pointer inside the chart, flipping to the other side of the
 * cursor near the right edge so it never leaves the card.
 */
export function ChartTooltip({
  x,
  y,
  containerWidth,
  title,
  rows,
  total,
}: {
  x: number;
  y: number;
  containerWidth: number;
  title: string;
  rows: TooltipRow[];
  total?: string;
}) {
  const flip = x > containerWidth - 190;
  return (
    <div
      className="pointer-events-none absolute z-20 min-w-[150px] rounded-md border border-border bg-popover/95 px-3 py-2 text-popover-foreground shadow-xl backdrop-blur-sm"
      style={{ left: x, top: y, transform: `translate(${flip ? "calc(-100% - 14px)" : "14px"}, -50%)` }}
    >
      <p className="mb-1.5 text-[11px] font-medium text-foreground">{title}</p>
      <ul className="space-y-1">
        {rows.map((row) => (
          <li key={row.key} className="flex items-center gap-2 text-[11px]">
            <span
              aria-hidden
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ background: row.color.stroke }}
            />
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{row.label}</span>
            <span className="font-mono tabular-nums text-foreground">{row.value}</span>
          </li>
        ))}
      </ul>
      {total ? (
        <p className="mt-1.5 flex items-center justify-between border-t border-border pt-1.5 text-[11px] text-muted-foreground">
          Total <span className="font-mono tabular-nums text-foreground">{total}</span>
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Hover                                                               */

export type HoverState = { index: number; x: number; y: number };

/**
 * Maps pointer position to a data index. Coordinates come from the SVG's own
 * bounding box so they line up with the drawn geometry at any zoom level.
 */
export function useHoverIndex(svgRef: RefObject<SVGSVGElement | null>) {
  const [hover, setHover] = useState<HoverState | null>(null);

  const track = (event: React.MouseEvent, resolve: (localX: number) => number) => {
    const box = svgRef.current?.getBoundingClientRect();
    if (!box) return;
    const x = event.clientX - box.left;
    const y = event.clientY - box.top;
    const index = resolve(x);
    if (index < 0) {
      setHover(null);
      return;
    }
    setHover({ index, x, y });
  };

  return { hover, track, clear: () => setHover(null) };
}

/* ------------------------------------------------------------------ */
/* Empty state                                                         */

/** The "no data" glyph the live dashboard shows in place of an empty chart. */
export function NoDataIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 256 256" fill="currentColor" className={className} aria-hidden>
      <path d="M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm71.87,53.27L136,114.14V40.37A88.19,88.19,0,0,1,199.87,77.27ZM120,40.37v82.4L48.9,163.83A87.4,87.4,0,0,1,40,128,88.12,88.12,0,0,1,120,40.37ZM128,216a87.62,87.62,0,0,1-71.1-36.35l139.32-80.4A87.42,87.42,0,0,1,216,128,88.1,88.1,0,0,1,128,216Z" />
    </svg>
  );
}

/** Centred empty state. `illustrated` matches the larger panel variant. */
export function ChartEmpty({
  title = "No data available",
  description = "No data is available for this time period.",
  illustrated = false,
}: {
  title?: string;
  description?: string;
  illustrated?: boolean;
}) {
  if (illustrated) {
    return (
      <div className="flex h-full w-full items-center justify-center">
        <div className="text-left text-zinc-400">
          <NoDataIcon className="mb-2 h-20 w-20 text-zinc-600" />
          <h2 className="text-xl font-medium text-white">No Data Available</h2>
          <p className="mb-4 text-white/40">There is no data available at this time.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full w-full items-center justify-center">
      <div className="text-center">
        <div className="text-xl font-bold text-white/60">{title}</div>
        <div className="mt-1 text-sm text-white/40">{description}</div>
      </div>
    </div>
  );
}
