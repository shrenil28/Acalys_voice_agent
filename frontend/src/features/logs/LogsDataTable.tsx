"use client";

/**
 * The log table shell. Local mode preserves the fixture-backed behaviour used by
 * tabs that have not migrated yet; server mode delegates sort/cursor/page-size
 * decisions to the backend while retaining the exact same table chrome.
 */

import { useMemo, useState, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ChevronsUpDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { Checkbox, EmptyState, RowsPerPageSelect, TableSkeleton } from "./log-primitives";

export type LogColumn<T> = {
  key: string;
  header?: string;
  width: number;
  /** Presence marks this column sortable in both local and server modes. */
  sortValue?: (row: T) => number | string | null;
  render: (row: T) => ReactNode;
  align?: "left" | "right";
};

export type LogSort = { key: string; dir: "asc" | "desc" };

export type ServerTableControl = {
  /** null means the backend's default ordering is active and no visible column owns it. */
  sort: LogSort | null;
  onSort: (sort: LogSort) => void;
  pageSize: number;
  onPageSize: (size: number) => void;
  pageIndex: number;
  totalCount: number;
  hasNext: boolean;
  canPrevious: boolean;
  onNext: () => void;
  onPrevious: () => void;
};

type LogsDataTableProps<T> = {
  rows: T[];
  columns: LogColumn<T>[];
  visibleKeys: string[];
  rowKey: (row: T) => string;
  defaultSort?: LogSort;
  server?: ServerTableControl;
  loading?: boolean;
  empty: { title: string; body?: string; icon: boolean };
  trailingColumn?: LogColumn<T>;
  onRowClick?: (row: T) => void;
};

export function LogsDataTable<T>({
  rows,
  columns,
  visibleKeys,
  rowKey,
  defaultSort,
  server,
  loading = false,
  empty,
  trailingColumn,
  onRowClick,
}: LogsDataTableProps<T>) {
  const [localSort, setLocalSort] = useState<LogSort | null>(defaultSort ?? null);
  const [page, setPage] = useState(0);
  const [rowsPerPage, setRowsPerPage] = useState("25");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const sort = server ? server.sort : localSort;

  const visible = useMemo(
    () => columns.filter((c) => visibleKeys.includes(c.key)),
    [columns, visibleKeys],
  );
  const rendered = trailingColumn ? [...visible, trailingColumn] : visible;

  const locallySorted = useMemo(() => {
    if (server || !sort) return rows;
    const column = columns.find((c) => c.key === sort.key);
    if (!column?.sortValue) return rows;
    const direction = sort.dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const left = column.sortValue!(a);
      const right = column.sortValue!(b);
      if (left === null && right === null) return 0;
      if (left === null) return 1;
      if (right === null) return -1;
      if (typeof left === "number" && typeof right === "number") return (left - right) * direction;
      return String(left).localeCompare(String(right)) * direction;
    });
  }, [rows, sort, columns, server]);

  const perPage = server?.pageSize ?? Number(rowsPerPage);
  const pageCount = Math.max(1, Math.ceil((server?.totalCount ?? locallySorted.length) / perPage));
  const safePage = server ? Math.min(server.pageIndex, pageCount - 1) : Math.min(page, pageCount - 1);
  const pageRows = server
    ? rows
    : locallySorted.slice(safePage * perPage, safePage * perPage + perPage);

  const gridTemplate = `16px ${rendered
    .map((c) => `minmax(${Math.round(c.width * 0.55)}px, ${c.width}fr)`)
    .join(" ")}`;
  const gridMinWidth =
    16 + rendered.reduce((sum, c) => sum + Math.round(c.width * 0.55), 0) + rendered.length * 16;

  const allOnPageSelected = pageRows.length > 0 && pageRows.every((row) => selected.has(rowKey(row)));

  const toggleAll = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (allOnPageSelected) pageRows.forEach((row) => next.delete(rowKey(row)));
      else pageRows.forEach((row) => next.add(rowKey(row)));
      return next;
    });

  const toggleRow = (key: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const toggleSort = (key: string) => {
    const next = sort?.key === key
      ? { key, dir: sort.dir === "asc" ? "desc" as const : "asc" as const }
      : { key, dir: "desc" as const };
    if (server) server.onSort(next);
    else setLocalSort(next);
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="mt-4 flex-1 overflow-auto">
        <div style={{ minWidth: gridMinWidth }}>
          <div
            style={{ gridTemplateColumns: gridTemplate }}
            className="sticky top-0 z-10 grid items-center gap-4 border-y border-zinc-800 bg-black px-4 py-2.5"
          >
            <button
              type="button"
              aria-label={allOnPageSelected ? "Clear selection" : "Select all rows on this page"}
              onClick={toggleAll}
              className="cursor-pointer"
            >
              <Checkbox on={allOnPageSelected} />
            </button>
            {rendered.map((column) => {
              const label = column.header ?? column.key;
              if (!column.sortValue) {
                return (
                  <span
                    key={column.key}
                    className={cn(
                      "min-w-0 truncate text-sm text-white/70",
                      column.align === "right" && "text-right",
                    )}
                  >
                    {label}
                  </span>
                );
              }
              const active = sort?.key === column.key;
              return (
                <button
                  key={column.key}
                  type="button"
                  onClick={() => toggleSort(column.key)}
                  aria-label={`Sort by ${label}, currently ${active ? (sort?.dir === "asc" ? "ascending" : "descending") : "unsorted"}`}
                  className={cn(
                    "flex min-w-0 cursor-pointer items-center gap-1 text-left text-sm transition-colors hover:text-white",
                    active ? "text-white" : "text-white/70",
                    column.align === "right" && "justify-end",
                  )}
                >
                  <span className="truncate">{label}</span>
                  {!active ? (
                    <ChevronsUpDown className="h-3 w-3 shrink-0 text-white/40" />
                  ) : sort?.dir === "asc" ? (
                    <ChevronUp className="h-3.5 w-3.5 shrink-0 text-teal-400" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-teal-400" />
                  )}
                </button>
              );
            })}
          </div>

          {loading ? (
            <TableSkeleton template={gridTemplate} count={rendered.length} />
          ) : (
            pageRows.map((row) => {
              const key = rowKey(row);
              return (
                <div
                  key={key}
                  style={{ gridTemplateColumns: gridTemplate }}
                  onClick={onRowClick ? () => onRowClick(row) : undefined}
                  className={cn(
                    "grid items-center gap-4 border-b border-zinc-800/60 px-4 py-3 transition-colors",
                    onRowClick && "cursor-pointer",
                    selected.has(key) ? "bg-teal-500/5" : "hover:bg-white/[0.02]",
                  )}
                >
                  <button
                    type="button"
                    aria-label={`Select row ${key}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleRow(key);
                    }}
                    className="cursor-pointer"
                  >
                    <Checkbox on={selected.has(key)} />
                  </button>
                  {rendered.map((column) => (
                    <div key={column.key} className={cn("min-w-0", column.align === "right" && "text-right")}>
                      {column.render(row)}
                    </div>
                  ))}
                </div>
              );
            })
          )}
        </div>

        {!loading && pageRows.length === 0 ? (
          <EmptyState title={empty.title} body={empty.body} icon={empty.icon} />
        ) : null}
      </div>

      <div className="mt-auto flex items-center justify-between border-t border-zinc-800 px-4 py-3">
        <span className="flex-1 text-sm text-white/50">
          {selected.size > 0 ? `${selected.size} selected` : `${(server?.totalCount ?? locallySorted.length).toLocaleString("en-US")} rows`}
        </span>
        <span className="flex items-center gap-2">
          <button
            type="button"
            aria-label="Previous page"
            disabled={server ? !server.canPrevious : safePage === 0}
            onClick={server ? server.onPrevious : () => setPage(Math.max(0, safePage - 1))}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white disabled:cursor-not-allowed disabled:opacity-30"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="text-sm text-white/70">Page {safePage + 1} of {pageCount}</span>
          <button
            type="button"
            aria-label="Next page"
            disabled={server ? !server.hasNext : safePage >= pageCount - 1}
            onClick={server ? server.onNext : () => setPage(Math.min(pageCount - 1, safePage + 1))}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white disabled:cursor-not-allowed disabled:opacity-30"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </span>
        <span className="flex flex-1 items-center justify-end gap-2">
          <span className="text-sm text-white/60">Rows per page</span>
          <RowsPerPageSelect
            value={String(perPage)}
            onChange={(next) => {
              if (server) server.onPageSize(Number(next));
              else {
                setRowsPerPage(next);
                setPage(0);
              }
            }}
          />
        </span>
      </div>
    </div>
  );
}
