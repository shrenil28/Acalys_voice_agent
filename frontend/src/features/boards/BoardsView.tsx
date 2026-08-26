"use client";

/**
 * Observe → Boards.
 *
 * A board is a named set of insight widgets plus the toolbar that scopes them.
 * The toolbar only appears once the board has a widget — an empty board shows
 * just its blurb, the way the live dashboard does.
 */

import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Calendar, ChartPie, ChevronDown, MoreHorizontal, Plus, RefreshCw, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { InsightWidget } from "./InsightWidget";
import { useBoardDnd } from "./use-board-dnd";
import { useGridColumns } from "./use-grid-columns";
import { layoutInsights } from "./board-layout";
import { FilterSelect } from "@/components/dashboard/FilterSelect";
import { useDismiss } from "../assistants/panel-primitives";
import { Toast, useToast } from "../monitoring/issue-ui";
import { CreateInsightModal } from "./CreateInsightModal";
import {
  ASSISTANT_OPTIONS,
  BUCKET_OPTIONS,
  RANGE_OPTIONS,
  REFRESH_OPTIONS,
} from "./board-options";
import { useBoards } from "@/features/boards/use-boards";
import type { Board, Insight } from "@/types/acalys-board";

export function BoardsView() {
  const {
    boards,
    hydrated,
    createBoard,
    updateBoard,
    deleteBoard,
    addInsight,
    updateInsight,
    deleteInsight,
    cloneInsight,
    moveInsight,
  } = useBoards();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  /** The widget the dialog is editing; null when it is creating a new one. */
  const [editing, setEditing] = useState<Insight | null>(null);
  const { toast, show, dismiss } = useToast();

  /* Falls back to the first board, which covers both the pre-hydration gap and
   * the moment after a delete — so no effect has to sync `activeId`. */
  const active = boards.find((b) => b.id === activeId) ?? boards[0] ?? null;

  const gridRef = useRef<HTMLDivElement>(null);
  const columns = useGridColumns();
  const placements = useMemo(
    () => layoutInsights(active?.insights ?? [], columns),
    [active?.insights, columns],
  );

  /* The drag listeners close over this the moment the grip is pressed, so a
   * re-render mid-drag cannot retarget a drop at a board it did not start on.
   * Left for the React Compiler to memoize rather than wrapped by hand. */
  const activeBoardId = active?.id;
  const onDrop = (
    from: number,
    to: number,
    column: number | null = null,
    row: number | null = null,
  ) => {
    if (!activeBoardId) return;
    const insight = active?.insights[from];
    let changed = false;
    if (insight && column !== null && row !== null) {
      const nextColumn = Math.min(column, Math.max(0, columns - Math.min(insight.span, columns)));
      if (nextColumn !== insight.column || row !== insight.row) {
        updateInsight(activeBoardId, insight.id, { column: nextColumn, row });
        changed = true;
      }
    }
    // Only announce a move that happened: dropping a widget back on its own
    // slot, or pressing an arrow at the end of the board, changes nothing.
    if (moveInsight(activeBoardId, from, to) || changed) {
      show("Board Updated", "Your board has been updated successfully.");
    }
  };

  const dnd = useBoardDnd({ gridRef, columns, onDrop });

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-zinc-800 px-4">
        <h1 className="font-semibold">Boards</h1>
        <span className="text-white/25">/</span>

        {active ? (
          <BoardPicker
            boards={boards}
            active={active}
            onSelect={setActiveId}
            onCreate={() => setActiveId(createBoard().id)}
          />
        ) : null}

        {active ? (
          <BoardMenu
            onRename={() => {
              const name = window.prompt("Rename board", active.name)?.trim();
              if (name) {
                updateBoard(active.id, { name });
                show("Board Updated", "Your board has been updated successfully.");
              }
            }}
            onDelete={() => {
              deleteBoard(active.id);
              setActiveId(null);
            }}
          />
        ) : null}

        <div className="ml-auto flex items-center gap-2">
          <Link
            href="/"
            aria-label="Open Composer"
            className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
          >
            <span className="relative flex h-5 w-5 items-center justify-center">
              <span
                aria-hidden
                className="absolute h-[18px] w-[18px] rounded-full bg-[radial-gradient(circle,rgba(83,185,171,0.6)_0%,rgba(83,185,171,0.3)_45%,rgba(0,0,0,0)_75%)] opacity-70 blur-sm"
              />
              <ComposerIcon className="relative z-10 h-3.5 w-3.5 rotate-45 text-teal-400" />
            </span>
            Composer
          </Link>
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            Create Insight
          </button>
        </div>
      </div>

      {/* Nothing renders until storage is read, so the empty state can't flash. */}
      {!hydrated || !active ? (
        <div className="grow" />
      ) : active.insights.length === 0 ? (
        <div className="flex grow flex-col items-center justify-center px-6 text-center">
          <ChartPie className="h-12 w-12 text-white/30" strokeWidth={1.25} />
          <h2 className="mt-6 text-xl font-semibold text-white">No widgets yet</h2>
          <p className="mt-3 text-sm text-white/50">
            Insights are a convenient way to visualize your Acalys call performance and metrics.
          </p>
          <p className="mt-1 text-sm text-white/50">
            Create your first insight widget to get started
          </p>
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="mt-6 flex h-10 cursor-pointer items-center gap-2 rounded-md bg-teal-600 px-4 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            Create Insight
          </button>
        </div>
      ) : (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-3 px-4 py-3">
            <FilterSelect
              value={active.range}
              options={RANGE_OPTIONS}
              placeholder="Range"
              clearable={false}
              onChange={(v) => v && updateBoard(active.id, { range: v })}
              className="w-[220px]"
              icon={<Calendar className="h-3.5 w-3.5 shrink-0 text-white/60" />}
            />
            <span className="text-sm text-white/70">grouped by</span>
            <FilterSelect
              value={active.bucket}
              options={BUCKET_OPTIONS}
              placeholder="Days"
              clearable={false}
              onChange={(v) => v && updateBoard(active.id, { bucket: v })}
              className="w-[130px]"
            />
            <FilterSelect
              value={active.assistant}
              options={ASSISTANT_OPTIONS}
              placeholder="All Assistants"
              clearable={false}
              onChange={(v) => v && updateBoard(active.id, { assistant: v })}
              className="w-[190px]"
            />

            <div className="ml-auto flex items-center gap-2">
              <button
                type="button"
                aria-label="Refresh board"
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-white"
              >
                <RefreshCw className="h-4 w-4" />
              </button>
              <FilterSelect
                value={active.refresh}
                options={REFRESH_OPTIONS}
                placeholder="Off"
                clearable={false}
                onChange={(v) => v && updateBoard(active.id, { refresh: v })}
                className="w-[110px]"
                align="right"
              />
            </div>
          </div>

          <div className="hide-scrollbar grow overflow-y-auto px-4 pb-4">
            <div
              ref={gridRef}
              className="grid min-h-[calc(100vh-145px)] content-start grid-cols-1 gap-x-4 [grid-auto-rows:10px] lg:grid-cols-2 2xl:grid-cols-3"
            >
              {active.insights.map((insight, index) => (
                <InsightWidget
                  key={insight.id}
                  insight={insight}
                  placement={placements.get(insight.id)}
                  board={active}
                  index={index}
                  columns={columns}
                  gridRef={gridRef}
                  dnd={dnd}
                  onEdit={() => setEditing(insight)}
                  onClone={() => {
                    cloneInsight(active.id, insight.id);
                    show("Board Updated", "Your board has been updated successfully.");
                  }}
                  onDelete={() => deleteInsight(active.id, insight.id)}
                  onResize={(size) => updateInsight(active.id, insight.id, size)}
                  onMoveBy={(delta) => onDrop(index, index + delta)}
                />
              ))}
            </div>
          </div>
        </>
      )}

      {(creating || editing) && active ? (
        <CreateInsightModal
          /* Remounts between widgets, so the builder never opens holding the
           * previous insight's queries. */
          key={editing?.id ?? "new"}
          initial={editing ?? undefined}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
          onSubmit={(insight) => {
            if (editing) updateInsight(active.id, editing.id, insight);
            else addInsight(active.id, insight);
            show("Board Updated", "Your board has been updated successfully.");
          }}
        />
      ) : null}

      <Toast toast={toast} onDismiss={dismiss} tone="success" />
    </div>
  );
}

function BoardPicker({
  boards,
  active,
  onSelect,
  onCreate,
}: {
  boards: Board[];
  active: Board;
  onSelect: (id: string) => void;
  onCreate: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Select board"
        onClick={() => setOpen((v) => !v)}
        className="flex h-8 min-w-[150px] cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white/80 transition-colors hover:bg-zinc-800"
      >
        <span className="truncate">{active.name}</span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div
          role="menu"
          className="absolute left-0 top-[calc(100%+6px)] z-[70] w-[180px] overflow-hidden rounded-lg border border-zinc-700 bg-neutral-900 py-1.5 shadow-[0_16px_40px_-8px_rgba(0,0,0,0.8)]"
        >
          {boards.map((board) => (
            <button
              key={board.id}
              type="button"
              role="menuitem"
              onClick={() => {
                onSelect(board.id);
                setOpen(false);
              }}
              className={cn(
                "block w-full cursor-pointer truncate px-4 py-2 text-left text-sm transition-colors hover:bg-white/10",
                board.id === active.id ? "text-white" : "text-white/80",
              )}
            >
              {board.name}
            </button>
          ))}

          <div className="my-1.5 h-px bg-zinc-800" />

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onCreate();
              setOpen(false);
            }}
            className="flex w-full cursor-pointer items-center gap-2 px-4 py-2 text-left text-sm text-white/80 transition-colors hover:bg-white/10 hover:text-white"
          >
            <Plus className="h-4 w-4" />
            New Board
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Actions available for the selected reporting board. */
function BoardMenu({ onRename, onDelete }: { onRename: () => void; onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Board options"
        onClick={() => setOpen((v) => !v)}
        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-white"
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>

      {open ? (
        <div
          role="menu"
          className="absolute left-0 top-[calc(100%+6px)] z-[70] w-[160px] overflow-hidden rounded-lg border border-zinc-700 bg-neutral-900 py-1.5 shadow-[0_16px_40px_-8px_rgba(0,0,0,0.8)]"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onRename();
            }}
            className="block w-full cursor-pointer px-4 py-2 text-left text-sm text-white/80 transition-colors hover:bg-white/10 hover:text-white"
          >
            Rename board
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onDelete();
            }}
            className="flex w-full cursor-pointer items-center gap-2 px-4 py-2 text-left text-sm text-rose-300 transition-colors hover:bg-rose-500/10"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete board
          </button>
        </div>
      ) : null}
    </div>
  );
}
