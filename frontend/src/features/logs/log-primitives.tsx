"use client";

/**
 * Filter and table furniture shared by the assistant-scoped Logs tab and the
 * account-wide Logs page. Both screens are the same product surface — one is
 * pre-filtered to a single assistant — so the controls live here once instead of
 * being re-implemented per screen.
 */

import { useState } from "react";
import { Check, ChevronDown, Inbox, LoaderCircle, RefreshCw, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useDismiss } from "../assistants/panel-primitives";
import { SineWaveLoader } from "@/components/dashboard/SineWaveLoader";

export const TRIGGER_CLASS =
  "flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white/60 transition-colors hover:border-zinc-700";

export function Checkbox({ on }: { on: boolean }) {
  return (
    <span
      className={cn(
        "flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] border transition-colors",
        on ? "border-teal-500 bg-teal-500" : "border-zinc-600",
      )}
    >
      {on ? <Check className="h-3 w-3 text-black" /> : null}
    </span>
  );
}

/** Label above each filter control, with the optional remove affordance. */
export function FilterSlot({
  label,
  onRemove,
  width = 190,
  children,
}: {
  label: string;
  onRemove?: () => void;
  /** Webhooks sizes its fields individually; the table tabs use one width. */
  width?: number;
  children: React.ReactNode;
}) {
  return (
    <div style={{ width }} className="shrink-0">
      <div className="mb-1 flex items-center gap-1">
        <span className="text-xs text-white/50">{label}</span>
        {onRemove ? (
          <button
            type="button"
            aria-label={`Remove ${label} filter`}
            onClick={onRemove}
            className="cursor-pointer text-white/40 transition-colors hover:text-white"
          >
            <X className="h-3 w-3" />
          </button>
        ) : null}
      </div>
      {children}
    </div>
  );
}

/** Search + (Select All) + checkbox rows — the shape every list filter uses. */
export function MultiSelectFilter({
  label,
  options,
  selected,
  onChange,
  searchPlaceholder = "Search...",
  emptyText,
  footer,
  disabled = false,
  disabledHint,
  remoteSearch,
  onRemoteSearch,
  loading = false,
  error,
  onRetry,
  hasMore = false,
  onLoadMore,
  selectedOptions = [],
}: {
  label: string;
  options: { id: string; label: string }[];
  selected: string[];
  onChange: (next: string[]) => void;
  searchPlaceholder?: string;
  emptyText?: string;
  footer?: string;
  disabled?: boolean;
  disabledHint?: string;
  /** When true, the parent owns search and option paging instead of filtering locally. */
  remoteSearch?: boolean;
  onRemoteSearch?: (query: string) => void;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  hasMore?: boolean;
  onLoadMore?: () => void;
  /** Selected values cached by the caller so they remain visible outside the current remote page. */
  selectedOptions?: { id: string; label: string }[];
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const selectedMap = new Map<string, { id: string; label: string }>();
  for (const option of selectedOptions) {
    if (selected.includes(option.id)) selectedMap.set(option.id, option);
  }

  const merged = new Map(selectedMap);
  for (const option of options) merged.set(option.id, option);

  // Remote result rows and retained selected values are deliberately separate.
  // A selected value that is outside the current page/query must stay actionable,
  // but it must not make a zero-result search look non-empty or participate in
  // "Select Loaded". If the current result page contains that selected value,
  // the normal result row owns it so the UI never renders a duplicate.
  const remoteResultIds = new Set(options.map((option) => option.id));
  const retainedSelectedRows = remoteSearch
    ? [...selectedMap.values()].filter((option) => !remoteResultIds.has(option.id))
    : [];
  const rows = remoteSearch
    ? options
    : [...merged.values()].filter((option) => option.label.toLowerCase().includes(query.trim().toLowerCase()));
  const allSelected = rows.length > 0 && rows.every((option) => selected.includes(option.id));

  const toggleOption = (id: string) => {
    onChange(selected.includes(id) ? selected.filter((value) => value !== id) : [...selected, id]);
  };

  return (
    <div ref={ref} className="relative" title={disabled ? disabledHint : undefined}>
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          TRIGGER_CLASS,
          selected.length > 0 && "text-white",
          disabled && "cursor-not-allowed opacity-45 hover:border-zinc-800",
        )}
      >
        <span className="truncate">{selected.length > 0 ? `${label} (${selected.length})` : label}</span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div className="absolute left-0 top-full z-50 mt-1 min-w-full max-w-[380px] rounded-md border border-zinc-800 bg-neutral-900 shadow-2xl">
          <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
            <input
              autoFocus
              value={query}
              onChange={(event) => {
                const next = event.target.value;
                setQuery(next);
                onRemoteSearch?.(next);
              }}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
            />
            {loading ? <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin text-white/40" /> : null}
          </div>

          {retainedSelectedRows.length > 0 ? (
            <div className="border-b border-zinc-800 py-1">
              <p className="px-3 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-wide text-white/35">Selected</p>
              {retainedSelectedRows.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => toggleOption(option.id)}
                  className="flex w-full items-center gap-2.5 whitespace-nowrap px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
                >
                  <Checkbox on />
                  <span className="truncate">{option.label}</span>
                </button>
              ))}
            </div>
          ) : null}

          {error ? (
            <div className="flex items-center justify-between gap-3 px-3 py-3 text-sm text-rose-300/80">
              <span className="min-w-0 flex-1">{error}</span>
              {onRetry ? (
                <button
                  type="button"
                  onClick={onRetry}
                  className="flex cursor-pointer items-center gap-1 rounded px-2 py-1 text-xs text-white/65 transition-colors hover:bg-zinc-800 hover:text-white"
                >
                  <RefreshCw className="h-3 w-3" /> Retry
                </button>
              ) : null}
            </div>
          ) : rows.length === 0 && !loading && emptyText ? (
            <p className="px-3 py-6 text-center text-sm text-white/60">{emptyText}</p>
          ) : (
            <div className="max-h-[260px] overflow-y-auto overscroll-contain py-1">
              {rows.length > 0 ? (
                <button
                  type="button"
                  onClick={() =>
                    onChange(
                      allSelected
                        ? selected.filter((id) => !rows.some((option) => option.id === id))
                        : [...new Set([...selected, ...rows.map((option) => option.id)])],
                    )
                  }
                  className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm font-medium text-white transition-colors hover:bg-zinc-800"
                >
                  <Checkbox on={allSelected} />
                  {remoteSearch ? "Select Loaded" : "Select All"}
                </button>
              ) : null}
              {rows.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => toggleOption(option.id)}
                  className="flex w-full items-center gap-2.5 whitespace-nowrap px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
                >
                  <Checkbox on={selected.includes(option.id)} />
                  <span className="truncate">{option.label}</span>
                </button>
              ))}
              {hasMore && onLoadMore ? (
                <button
                  type="button"
                  disabled={loading}
                  onClick={onLoadMore}
                  className="w-full cursor-pointer border-t border-zinc-800 px-3 py-2.5 text-center text-xs text-teal-300/80 transition-colors hover:bg-zinc-800/70 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {loading ? "Loading…" : "Load more"}
                </button>
              ) : null}
            </div>
          )}

          {footer ? <p className="border-t border-zinc-800 px-3 py-2.5 text-xs text-white/50">{footer}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

/** Free-text filter that keeps its value in a popover, like the live UI. */
export function TextFilter({
  label,
  value,
  onChange,
}: {
  label: string;
  value?: string;
  onChange?: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [internal, setInternal] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const current = value ?? internal;
  const commit = (next: string) => {
    if (onChange) onChange(next);
    else setInternal(next);
  };

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={cn(TRIGGER_CLASS, "justify-start", current && "text-white")}
      >
        <span className="truncate">{current || label}</span>
      </button>
      {open ? (
        <div className="absolute left-0 top-full z-50 mt-1 w-[290px] rounded-md border border-zinc-800 bg-neutral-900 p-2.5 shadow-2xl">
          <input
            autoFocus
            value={current}
            onChange={(event) => commit(event.target.value)}
            placeholder={`Enter ${label}`}
            aria-label={`Enter ${label}`}
            className="w-full rounded-md border border-zinc-700 bg-neutral-900 px-3 py-2 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
          />
        </div>
      ) : null}
    </div>
  );
}

/** The two icon buttons at the end of the filter row: add-filter and columns. */
export function ToolbarMenu({
  icon,
  ariaLabel,
  heading,
  items,
  checked,
  onToggle,
  searchable,
}: {
  icon: React.ReactNode;
  ariaLabel: string;
  heading?: string;
  items: string[];
  checked: string[];
  onToggle: (item: string) => void;
  searchable?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const rows = items.filter((item) => item.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label={ariaLabel}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "flex h-9 w-9 cursor-pointer items-center justify-center rounded-md border border-zinc-800 bg-neutral-900 transition-colors hover:border-zinc-700",
          open ? "text-white" : "text-white/60",
        )}
      >
        {icon}
      </button>

      {open ? (
        <div className="absolute right-0 top-full z-50 mt-1 w-[290px] rounded-md border border-zinc-800 bg-neutral-900 shadow-2xl">
          {searchable ? (
            <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
              <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
              <input
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={searchable}
                aria-label={searchable}
                className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
              />
            </div>
          ) : null}
          {heading ? <p className="px-3 pb-1 pt-2.5 text-xs text-white/50">{heading}</p> : null}
          <div className="max-h-[340px] overflow-y-auto overscroll-contain py-1">
            {rows.map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => onToggle(item)}
                className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
              >
                <Checkbox on={checked.includes(item)} />
                {item}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Placeholder rows shown while a log query is in flight. */
export function TableSkeleton(props?: { template?: string; count?: number }) {
  void props;
  return (
    <div className="flex h-64 w-full items-center justify-center py-16">
      <SineWaveLoader fullScreen={false} />
    </div>
  );
}

export function EmptyState({ title, body, icon }: { title: string; body?: string; icon: boolean }) {
  if (!icon) {
    return <p className="py-10 text-center text-sm text-white/70">{title}</p>;
  }
  return (
    <div className="flex flex-1 flex-col items-center justify-center py-24">
      <Inbox className="h-14 w-14 text-zinc-700" strokeWidth={1.2} />
      <p className="mt-5 text-xl font-semibold text-white">{title}</p>
      {body ? <p className="mt-1 text-sm text-white/50">{body}</p> : null}
    </div>
  );
}

export const ROWS_PER_PAGE = ["10", "25", "50", "100"];
/** The same options as numbers, so a page size read from the URL can be validated. */
export const ROWS_PER_PAGE_VALUES = ROWS_PER_PAGE.map(Number);

/** The footer's rows-per-page select. */
export function RowsPerPageSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <span className="relative">
      <select
        value={value}
        aria-label="Rows per page"
        onChange={(event) => onChange(event.target.value)}
        className="h-8 cursor-pointer appearance-none rounded-md border border-zinc-800 bg-neutral-900 pl-3 pr-7 text-sm text-white outline-none focus-visible:border-teal-500"
      >
        {ROWS_PER_PAGE.map((rowCount) => (
          <option key={rowCount} value={rowCount}>
            {rowCount}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-white/50" />
    </span>
  );
}
