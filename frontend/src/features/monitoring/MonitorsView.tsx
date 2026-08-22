"use client";

/**
 * `/monitoring/monitors` — the "Monitor Your Calls" pitch until the first monitor
 * exists, then the toolbar, table and pagination the live page uses.
 *
 * Last Triggered is read off the same call history the Metrics and Logs pages
 * work from, so a monitor's timestamp points at a call that actually happened.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  BarChart3,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  Clipboard,
  CopyPlus,
  EyeOff,
  ListFilter,
  PencilLine,
  Plus,
  Search,
  Trash2,
  Wrench,
  Zap,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { Checkbox } from "../logs/log-primitives";
import { formatLogTime } from "../logs/log-cells";
import { useDismiss } from "../assistants/panel-primitives";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import { useMonitors } from "@/features/monitoring/use-monitors";
import { MONITOR_CATEGORIES, type Monitor, type MonitorCategory } from "@/types/acalys-monitor";
import { lastTriggeredAt } from "./monitor-metrics";

const ROWS_PER_PAGE = ["25", "50", "100"];

const MENU_ITEM =
  "flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800";

type SortKey = "Status" | "Summary" | "Category" | "Assistants" | "Last Triggered" | "Last Saved";

/** Green dot + label, as the live status cell renders it. */
function StatusCell({ status }: { status: Monitor["status"] }) {
  return (
    <span className="flex items-center gap-2">
      <span className={cn("block h-2 w-2 rounded-full", status === "Active" ? "bg-green-500" : "bg-zinc-600")} />
      <span className="block overflow-hidden text-ellipsis whitespace-nowrap font-medium text-white/60">
        {status}
      </span>
    </span>
  );
}

function CategoryCell({ category }: { category: MonitorCategory }) {
  return (
    <span className="inline-flex items-center gap-2 rounded-md bg-zinc-900 px-2.5 py-1.5 text-white/60">
      <Wrench className="h-4 w-4" />
      {category}
    </span>
  );
}

/** Sortable column header. */
function Th({
  label,
  sortKey,
  sort,
  onSort,
  className,
}: {
  label: string;
  sortKey?: SortKey;
  sort: { key: SortKey; dir: "asc" | "desc" } | null;
  onSort: (key: SortKey) => void;
  className?: string;
}) {
  if (!sortKey) {
    return <th className={cn("h-12 pl-4 pr-0 text-left align-middle font-medium text-zinc-400", className)}>{label}</th>;
  }

  const active = sort?.key === sortKey;
  return (
    <th className={cn("h-12 pl-4 pr-0 text-left align-middle font-medium text-zinc-400", className)}>
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={cn(
          "flex cursor-pointer items-center gap-1.5 transition-colors hover:text-white",
          active && "text-white",
        )}
      >
        {label}
        <ChevronsUpDown className={cn("h-3.5 w-3.5", active ? "text-teal-400" : "text-white/30")} />
      </button>
    </th>
  );
}

export function MonitorsView() {
  const { monitors, hydrated, createMonitor, deleteMonitor, setStatus, enableDefaults } = useMonitors();

  const router = useRouter();
  const [query, setQuery] = useState("");
  const [categories, setCategories] = useState<MonitorCategory[]>([]);
  const [filterOpen, setFilterOpen] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [rowsPerPage, setRowsPerPage] = useState("100");
  const [rowsOpen, setRowsOpen] = useState(false);
  const [page, setPage] = useState(0);
  const [menuFor, setMenuFor] = useState<string | null>(null);

  const filterRef = useDismiss(filterOpen, () => setFilterOpen(false));
  const rowsRef = useDismiss(rowsOpen, () => setRowsOpen(false));
  const menuRef = useDismiss(menuFor !== null, () => setMenuFor(null));


  const scopeLabel = (monitor: Monitor) => {
    if (monitor.assistantIds.length === 0) return "All";
    const names = monitor.assistantIds.map(
      (id) => METRICS_ASSISTANTS.find((assistant) => assistant.id === id)?.name ?? "Unknown",
    );
    return names.length > 1 ? `${names[0]} +${names.length - 1}` : names[0];
  };

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = monitors.filter(
      (monitor) =>
        (needle === "" ||
          monitor.name.toLowerCase().includes(needle) ||
          monitor.description.toLowerCase().includes(needle)) &&
        (categories.length === 0 || categories.includes(monitor.category)),
    );

    if (!sort) return filtered;
    const direction = sort.dir === "asc" ? 1 : -1;
    const value = (monitor: Monitor) => {
      switch (sort.key) {
        case "Status":
          return monitor.status;
        case "Category":
          return monitor.category;
        case "Assistants":
          return scopeLabel(monitor);
        case "Last Triggered":
          return lastTriggeredAt(monitor) ?? "";
        case "Last Saved":
          return monitor.updatedAt;
        case "Summary":
        default:
          return monitor.name;
      }
    };
    return [...filtered].sort((a, b) => String(value(a)).localeCompare(String(value(b))) * direction);
  }, [monitors, query, categories, sort]);

  const perPage = Number(rowsPerPage);
  const pageCount = Math.max(1, Math.ceil(rows.length / perPage));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = rows.slice(safePage * perPage, safePage * perPage + perPage);
  const allSelected = pageRows.length > 0 && pageRows.every((monitor) => selected.has(monitor.id));

  const toggleSort = (key: SortKey) =>
    setSort((prev) => (prev && prev.key === key ? { key, dir: prev.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      {/* Page header */}
      <div className="flex h-[52px] shrink-0 items-center border-b border-zinc-800">
        <div className="flex-1 overflow-hidden px-4">
          <h1 className="w-max font-semibold">Monitors</h1>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 pr-4">
          <Link
            href="/"
            aria-label="Open Composer"
            className="flex h-8 items-center gap-2 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800 hover:text-zinc-50"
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
            onClick={() => router.push("/monitoring/monitors/new")}
            className="flex h-8 cursor-pointer items-center justify-center rounded-md bg-teal-500/80 px-3 text-xs font-bold leading-4 text-white shadow-sm transition-colors hover:bg-teal-500 hover:shadow-[rgba(55,170,157,0.3)_0px_4px_6px_-1px]"
          >
            New Monitor
          </button>
        </div>
      </div>

      {/* Nothing renders until storage is read, so the empty state can't flash. */}
      {!hydrated ? (
        <div className="flex-1" />
      ) : monitors.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <BarChart3 className="h-12 w-12 text-zinc-600" strokeWidth={1.5} />
          <h2 className="mt-5 text-xl font-semibold text-white">Monitor Your Calls</h2>
          <p className="mt-2 max-w-[320px] text-sm leading-6 text-white/45">
            Create monitors to track call quality, compliance, and effectiveness.
          </p>
          <p className="mt-5 max-w-[330px] text-sm leading-6 text-white/70">
            Monitors help you identify issues and ensure your AI assistants are performing as expected.
          </p>

          <button
            type="button"
            onClick={enableDefaults}
            className="mt-6 flex h-11 w-[330px] cursor-pointer items-center justify-center gap-2 rounded-md bg-teal-500 text-sm font-medium text-white transition-colors hover:bg-teal-400"
          >
            <Zap className="h-4 w-4" />
            Enable Default Monitors for free
          </button>
          <button
            type="button"
            onClick={() => router.push("/monitoring/monitors/new")}
            className="mt-2 flex h-11 w-[330px] cursor-pointer items-center justify-center gap-2 rounded-md border border-zinc-800 bg-neutral-900 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
          >
            <Plus className="h-4 w-4" />
            Create Monitor
          </button>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Toolbar */}
          <div className="sticky top-0 z-20 flex h-[52px] shrink-0 items-center justify-between gap-4 border-b border-zinc-800 bg-neutral-900 px-4">
            <div className="relative flex flex-1 items-center gap-2">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/40" />
              <input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(0);
                }}
                placeholder="Search monitors"
                aria-label="Search monitors"
                className="h-8 w-full max-w-sm rounded-md border border-zinc-800 bg-zinc-900 py-1 pl-9 pr-3 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-700 focus-visible:border-teal-500"
              />

              <div ref={filterRef} className="relative">
                <button
                  type="button"
                  aria-haspopup="listbox"
                  aria-expanded={filterOpen}
                  onClick={() => setFilterOpen((v) => !v)}
                  className={cn(
                    "flex h-9 w-24 cursor-pointer items-center justify-center gap-2 rounded-lg border border-zinc-800/50 text-sm font-medium transition-colors hover:border-zinc-800 hover:bg-zinc-900/50 hover:text-white",
                    categories.length > 0 ? "text-white" : "text-white/50",
                  )}
                >
                  <ListFilter className="h-4 w-4" />
                  Filter
                </button>

                {filterOpen ? (
                  <div className="absolute left-0 top-full z-30 mt-1 w-[200px] rounded-md border border-zinc-800 bg-neutral-900 py-1 shadow-2xl">
                    <p className="px-3 pb-1 pt-2 text-xs text-white/50">Category</p>
                    {MONITOR_CATEGORIES.map((category) => (
                      <button
                        key={category}
                        type="button"
                        onClick={() =>
                          setCategories((prev) =>
                            prev.includes(category)
                              ? prev.filter((c) => c !== category)
                              : [...prev, category],
                          )
                        }
                        className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
                      >
                        <Checkbox on={categories.includes(category)} />
                        {category}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {/* Table */}
          <div className="min-h-0 flex-1 overflow-auto">
            <table className="w-full border-collapse text-sm leading-5">
              <thead>
                <tr className="border-b border-zinc-800 bg-black align-middle">
                  <th className="h-12 w-10 pl-4 pr-0 text-left align-middle">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={allSelected}
                      aria-label="Select all"
                      onClick={() =>
                        setSelected((prev) => {
                          const next = new Set(prev);
                          if (allSelected) pageRows.forEach((monitor) => next.delete(monitor.id));
                          else pageRows.forEach((monitor) => next.add(monitor.id));
                          return next;
                        })
                      }
                      className="cursor-pointer"
                    >
                      <Checkbox on={allSelected} />
                    </button>
                  </th>
                  <Th label="Status" sortKey="Status" sort={sort} onSort={toggleSort} />
                  <Th label="Summary" sortKey="Summary" sort={sort} onSort={toggleSort} />
                  <Th label="Notifications" sort={sort} onSort={toggleSort} />
                  <Th label="Category" sortKey="Category" sort={sort} onSort={toggleSort} />
                  <Th label="Assistants" sortKey="Assistants" sort={sort} onSort={toggleSort} />
                  <Th label="Last Triggered" sortKey="Last Triggered" sort={sort} onSort={toggleSort} />
                  <Th label="Last Saved" sortKey="Last Saved" sort={sort} onSort={toggleSort} />
                  <th className="h-12 w-12 pl-4 pr-4" />
                </tr>
              </thead>
              <tbody>
                {pageRows.map((monitor) => {
                  const triggered = lastTriggeredAt(monitor);
                  return (
                    <tr
                      key={monitor.id}
                      className="border-b border-zinc-800 align-middle transition-colors hover:bg-white/[0.04]"
                    >
                      <td className="py-2 pl-4 pr-0 align-middle">
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={selected.has(monitor.id)}
                          aria-label={`Select ${monitor.name}`}
                          onClick={() =>
                            setSelected((prev) => {
                              const next = new Set(prev);
                              if (next.has(monitor.id)) next.delete(monitor.id);
                              else next.add(monitor.id);
                              return next;
                            })
                          }
                          className="cursor-pointer"
                        >
                          <Checkbox on={selected.has(monitor.id)} />
                        </button>
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <StatusCell status={monitor.status} />
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <button
                          type="button"
                          onClick={() => router.push(`/monitoring/monitors/${monitor.id}/edit`)}
                          className="block max-w-[280px] cursor-pointer text-left"
                        >
                          <span className="block truncate text-sm font-medium text-white">{monitor.name}</span>
                          <span className="mt-0.5 block truncate text-xs text-white/45">
                            {monitor.description}
                          </span>
                        </button>
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <span className="flex items-center gap-2">
                          <span
                            className={cn(
                              "block h-2 w-2 rounded-full",
                              monitor.notifiers.length > 0 ? "bg-teal-400" : "bg-zinc-600",
                            )}
                          />
                          <span className="text-white/60">
                            {monitor.notifiers.length === 0
                              ? "No notifiers"
                              : `${monitor.notifiers.length} notifier${monitor.notifiers.length === 1 ? "" : "s"}`}
                          </span>
                        </span>
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <CategoryCell category={monitor.category} />
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <span className="text-white/60">{scopeLabel(monitor)}</span>
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <span className="whitespace-nowrap text-white/60">
                          {triggered ? formatLogTime(triggered) : "—"}
                        </span>
                      </td>
                      <td className="py-2 pl-3 pr-0 align-middle">
                        <span className="whitespace-nowrap text-white/60">{formatLogTime(monitor.updatedAt)}</span>
                      </td>
                      <td className="relative py-2 pl-3 pr-4 align-middle">
                        <button
                          type="button"
                          aria-label="Monitor actions"
                          onClick={() => setMenuFor(menuFor === monitor.id ? null : monitor.id)}
                          className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/10 hover:text-white"
                        >
                          <span className="text-lg leading-none">⋯</span>
                        </button>

                        {menuFor === monitor.id ? (
                          <div
                            ref={menuRef}
                            className="absolute right-4 top-full z-30 w-[190px] rounded-md border border-zinc-800 bg-neutral-900 py-1 shadow-2xl"
                          >
                            <button
                              type="button"
                              onClick={() => router.push(`/monitoring/monitors/${monitor.id}/edit`)}
                              className={MENU_ITEM}
                            >
                              <PencilLine className="h-4 w-4 text-white/50" />
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                navigator.clipboard?.writeText(monitor.id);
                                setMenuFor(null);
                              }}
                              className={MENU_ITEM}
                            >
                              <Clipboard className="h-4 w-4 text-white/50" />
                              Copy ID
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setStatus(monitor.id, monitor.status === "Active" ? "Paused" : "Active");
                                setMenuFor(null);
                              }}
                              className={MENU_ITEM}
                            >
                              <EyeOff className="h-4 w-4 text-white/50" />
                              {monitor.status === "Active" ? "Mark Inactive" : "Mark Active"}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                // A copy starts paused so it can be reviewed before it fires.
                                createMonitor({
                                  name: `${monitor.name} (copy)`,
                                  description: monitor.description,
                                  events: monitor.events,
                                  event: monitor.event,
                                  category: monitor.category,
                                  status: "Paused",
                                  notifiers: monitor.notifiers,
                                  assistantIds: monitor.assistantIds,
                                  thresholds: monitor.thresholds,
                                });
                                setMenuFor(null);
                              }}
                              className={MENU_ITEM}
                            >
                              <CopyPlus className="h-4 w-4 text-white/50" />
                              Duplicate
                            </button>
                            <div className="my-1 border-t border-zinc-800" />
                            <button
                              type="button"
                              onClick={() => {
                                deleteMonitor(monitor.id);
                                setMenuFor(null);
                              }}
                              className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left text-sm text-rose-300 transition-colors hover:bg-rose-500/10"
                            >
                              <Trash2 className="h-4 w-4" />
                              Delete
                            </button>
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            {pageRows.length === 0 ? (
              <p className="py-10 text-center text-sm text-white/60">No monitors match this view.</p>
            ) : null}
          </div>

          {/* Pagination */}
          <div className="sticky bottom-0 z-20 flex h-[52px] shrink-0 items-center justify-between border-t border-zinc-800 bg-neutral-900 px-4">
            <div className="flex items-center">
              <button
                type="button"
                aria-label="Previous page"
                disabled={safePage === 0}
                onClick={() => setPage(Math.max(0, safePage - 1))}
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="block min-w-16 text-center text-sm leading-5 text-white/60">
                {safePage + 1} of {pageCount}
              </span>
              <button
                type="button"
                aria-label="Next page"
                disabled={safePage >= pageCount - 1}
                onClick={() => setPage(Math.min(pageCount - 1, safePage + 1))}
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            <div ref={rowsRef} className="relative">
              <button
                type="button"
                aria-haspopup="listbox"
                aria-expanded={rowsOpen}
                aria-label="Rows per page"
                onClick={() => setRowsOpen((v) => !v)}
                className="flex h-8 w-20 cursor-pointer items-center justify-between rounded-lg border border-zinc-800 px-3 text-sm text-white transition-colors hover:bg-zinc-800"
              >
                {rowsPerPage}
                <ChevronDown className="h-4 w-4 text-white/50" />
              </button>
              {rowsOpen ? (
                <div className="absolute bottom-full right-0 z-30 mb-1 w-20 overflow-hidden rounded-lg border border-zinc-800 bg-neutral-900 py-1 shadow-2xl">
                  {ROWS_PER_PAGE.map((size) => (
                    <button
                      key={size}
                      type="button"
                      onClick={() => {
                        setRowsPerPage(size);
                        setPage(0);
                        setRowsOpen(false);
                      }}
                      className="w-full cursor-pointer px-3 py-1.5 text-left text-sm text-white transition-colors hover:bg-zinc-800"
                    >
                      {size}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
