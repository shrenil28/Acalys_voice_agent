"use client";

/**
 * One insight on the board canvas.
 *
 * The widget owns three interactions the board itself stays out of: the grip
 * that starts a drag, the corner that resizes it, and the menu behind the three
 * dots. Size is committed to the store on release rather than on every pointer
 * move -- a resize is a hundred events, and localStorage is a synchronous write.
 */

import { useRef, useState } from "react";
import { BarChart3, Copy, GripVertical, MoreVertical, Pencil, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { useDismiss } from "../assistants/panel-primitives";
import { InsightChart } from "./InsightChart";
import { computeInsightSeries, isEmptySeries } from "./insight-data";
import { RANGE_OPTIONS, labelOf } from "./board-options";
import {
  GRID_GAP,
  clampColumn,
  clampHeight,
  clampSpan,
  columnUnit,
  spanFromDrag,
  type WidgetPlacement,
} from "./board-layout";
import type { BoardDnd } from "./use-board-dnd";
import type { Board, Insight } from "@/types/acalys-board";

/** Arrow keys that step a focused grip through the board's order. */
const ARROW_STEP: Record<string, number | undefined> = {
  ArrowLeft: -1,
  ArrowUp: -1,
  ArrowRight: 1,
  ArrowDown: 1,
};

export function InsightWidget({
  insight,
  placement,
  board,
  index,
  columns,
  gridRef,
  dnd,
  onEdit,
  onClone,
  onDelete,
  onResize,
  onMoveBy,
}: {
  insight: Insight;
  placement?: WidgetPlacement;
  board: Board;
  index: number;
  /** Columns the grid currently has, which caps how wide this widget may go. */
  columns: number;
  gridRef: React.RefObject<HTMLDivElement | null>;
  dnd: BoardDnd;
  onEdit: () => void;
  onClone: () => void;
  onDelete: () => void;
  onResize: (size: { span: number; height: number }) => void;
  /** Keyboard reordering: -1 moves the widget one slot earlier, +1 one later. */
  onMoveBy: (delta: number) => void;
}) {
  /** Set only while the corner is held, so the drag is smooth without writing. */
  const [preview, setPreview] = useState<{
    span: number;
    height: number;
    /** Continuous pixel width while held; the persisted size remains a grid span. */
    width: number;
  } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useDismiss(menuOpen, () => setMenuOpen(false));

  const held = useRef(false);

  const span = clampSpan(preview?.span ?? placement?.span ?? insight.span, columns);
  const column = clampColumn(placement?.column ?? insight.column, span, columns);
  const row = placement?.row ?? Math.max(0, insight.row ?? 0);
  const height = clampHeight(preview?.height ?? insight.height);
  const rowSpan = placement?.rowSpan ?? Math.ceil((height + GRID_GAP) / 10);

  const dragging = dnd.fromIndex === index;
  const isDropTarget = dnd.fromIndex !== null && dnd.overIndex === index;

  const startResize = (e: React.PointerEvent) => {
    if (e.button !== 0 || held.current) return;
    e.preventDefault();
    e.stopPropagation();
    held.current = true;

    const startX = e.clientX;
    const startY = e.clientY;
    const startSpan = span;
    const startHeight = height;
    const startWidth = e.currentTarget.parentElement?.getBoundingClientRect().width ?? 0;
    // Measured once: the grid's own width does not change during the drag.
    const gridWidth = gridRef.current?.clientWidth ?? 0;
    const unit = columnUnit(gridWidth, columns);
    const minimumWidth = Math.max(1, unit - GRID_GAP);
    const maximumWidth = Math.max(minimumWidth, gridWidth - column * unit);

    let next = { span: startSpan, height: startHeight, width: startWidth };

    const onMove = (ev: PointerEvent) => {
      next = {
        span: spanFromDrag(startSpan, ev.clientX - startX, unit, columns),
        height: clampHeight(startHeight + ev.clientY - startY),
        width: Math.min(maximumWidth, Math.max(minimumWidth, startWidth + ev.clientX - startX)),
      };
      setPreview(next);
    };

    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      held.current = false;
      setPreview(null);
      if (next.span !== insight.span || next.height !== insight.height) {
        onResize({ span: next.span, height: next.height });
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    document.body.style.cursor = "nwse-resize";
    document.body.style.userSelect = "none";
  };

  // Recomputed per render rather than cached: the board toolbar's range, bucket
  // and assistant all feed it, and a stale series would quietly answer a
  // question the user is no longer asking.
  const series = computeInsightSeries(insight, board);
  const empty = series.points.length === 0 || isEmptySeries(series);

  const rangeLabel = labelOf(RANGE_OPTIONS, board.range, "Last 30 Days").toLowerCase();
  const bucketLabel = board.bucket === "weekly" ? "week" : "day";

  /** Grip and menu button fade in on hover, but must not fade out under an open menu. */
  const revealed = menuOpen
    ? "opacity-100"
    : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100";

  return (
    <div
      style={{
        height,
        gridColumn: `${column + 1} / span ${preview ? clampSpan(insight.span, columns) : span}`,
        gridRow: `${row + 1} / span ${rowSpan}`,
        width: preview ? preview.width : undefined,
        maxWidth: preview ? "none" : undefined,
      }}
      className={cn(
        "rounded-lg transition-colors",
        preview && "relative z-40",
        // The slot the widget would land in, filled the way the live board fills it.
        isDropTarget && "bg-teal-500/15 ring-1 ring-teal-500/40",
      )}
    >
      <div
        style={
          dnd.ghost && dragging
            ? {
                position: "fixed",
                left: dnd.ghost.x,
                top: dnd.ghost.y,
                width: dnd.ghost.width,
                height: dnd.ghost.height,
              }
            : undefined
        }
        className={cn(
          "group relative flex h-full w-full flex-col overflow-hidden rounded-lg border border-zinc-800 bg-neutral-900",
          dragging && "pointer-events-none z-50 opacity-90 shadow-2xl ring-1 ring-teal-500/60",
        )}
      >
        <div className="flex shrink-0 items-start gap-1.5 border-b border-zinc-800/70 px-2.5 py-3">
          <button
            type="button"
            aria-label={`Drag ${insight.name}`}
            aria-keyshortcuts="ArrowLeft ArrowRight"
            onPointerDown={(e) => dnd.onGrab(index, e)}
            onKeyDown={(e) => {
              // The pointer drag has no keyboard equivalent, so the grip doubles
              // as one: focus it and step the widget through the board.
              const delta = ARROW_STEP[e.key];
              if (delta === undefined) return;
              e.preventDefault();
              onMoveBy(delta);
            }}
            className={cn(
              "mt-0.5 flex h-4 w-4 shrink-0 cursor-grab items-center justify-center text-white/35 transition-opacity focus-visible:outline-1 focus-visible:outline-teal-400 active:cursor-grabbing",
              revealed,
            )}
          >
            <GripVertical className="h-4 w-4" />
          </button>

          <BarChart3 className="mt-0.5 h-4 w-4 shrink-0 text-white/60" />

          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-medium text-white">{insight.name}</h3>
            <p className="mt-0.5 truncate text-xs text-white/40">
              {rangeLabel.charAt(0).toUpperCase() + rangeLabel.slice(1)} grouped by {bucketLabel}
            </p>
          </div>

          <div ref={menuRef} className="relative shrink-0">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label={`${insight.name} options`}
              onClick={() => setMenuOpen((v) => !v)}
              className={cn(
                "flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-white",
                revealed,
              )}
            >
              <MoreVertical className="h-4 w-4" />
            </button>

            {menuOpen ? (
              <div
                role="menu"
                className="absolute right-0 top-[calc(100%+6px)] z-[70] w-[150px] overflow-hidden rounded-lg border border-zinc-700 bg-neutral-900 py-1.5 shadow-[0_16px_40px_-8px_rgba(0,0,0,0.8)]"
              >
                <MenuItem
                  icon={<Pencil className="h-3.5 w-3.5" />}
                  label="Edit"
                  onSelect={() => {
                    setMenuOpen(false);
                    onEdit();
                  }}
                />
                <MenuItem
                  icon={<Copy className="h-3.5 w-3.5" />}
                  label="Clone"
                  onSelect={() => {
                    setMenuOpen(false);
                    onClone();
                  }}
                />
                <MenuItem
                  icon={<Trash2 className="h-3.5 w-3.5" />}
                  label="Delete"
                  tone="danger"
                  onSelect={() => {
                    setMenuOpen(false);
                    onDelete();
                  }}
                />
              </div>
            ) : null}
          </div>
        </div>

        {series.unsupportedReason ? (
          <div className="flex flex-1 flex-col items-center justify-center px-4 text-center">
            <p className="text-lg font-semibold text-white/45">Not measured yet</p>
            <p className="mt-1.5 text-sm text-white/35">{series.unsupportedReason}</p>
          </div>
        ) : empty ? (
          <div className="flex flex-1 flex-col items-center justify-center px-4 text-center">
            <p className="text-lg font-semibold text-white/45">No data available</p>
            <p className="mt-1.5 text-sm text-white/35">
              No data is available for this time period.
            </p>
          </div>
        ) : (
          <div className="min-h-0 flex-1 pb-1 pt-2">
            <InsightChart chart={insight.chart} series={series} />
          </div>
        )}

        <div
          role="separator"
          aria-label={`Resize ${insight.name}`}
          onPointerDown={startResize}
          className="absolute bottom-0 right-0 h-5 w-5 cursor-nwse-resize"
        >
          <span className="absolute bottom-[5px] right-[5px] block h-1.5 w-1.5 border-b border-r border-white/40" />
          <span className="absolute bottom-[5px] right-[5px] block h-2.5 w-2.5 border-b border-r border-white/20" />
        </div>
      </div>
    </div>
  );
}

function MenuItem({
  icon,
  label,
  onSelect,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  onSelect: () => void;
  tone?: "danger";
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onSelect}
      className={cn(
        "flex w-full cursor-pointer items-center gap-2 px-3.5 py-2 text-left text-sm transition-colors",
        tone === "danger"
          ? "text-rose-300 hover:bg-rose-500/10"
          : "text-white/80 hover:bg-white/10 hover:text-white",
      )}
    >
      {icon}
      {label}
    </button>
  );
}
