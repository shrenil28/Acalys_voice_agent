"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Calendar,
  ListFilter,
  Settings2,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  ChevronsUpDown,
  ZoomIn,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useDismiss } from "../panel-primitives";
import {
  Checkbox,
  EmptyState,
  FilterSlot,
  MultiSelectFilter,
  RowsPerPageSelect,
  TableSkeleton,
  TextFilter,
  ToolbarMenu,
  TRIGGER_CLASS,
} from "../../logs/log-primitives";

/* ------------------------------------------------------------------ */
/* Static data                                                         */
/* ------------------------------------------------------------------ */

const LOG_SUBTABS = ["Calls", "Chat", "Sessions", "Webhooks"] as const;
type LogSubtab = (typeof LOG_SUBTABS)[number];

const CALL_TYPES = ["Inbound Phone Call", "Outbound Phone Call", "Web Call"];

/** Squad rows as they appear in the live account. */
const SQUADS = [
  { id: "0fd41718", label: "shrenil (New • 0fd41718)" },
  { id: "34b8bd23", label: "shrenil (Updated 16 hours ago • 34b8bd23)" },
];

/** Every filter the "add filter" menu offers, in order. The first six are on by default. */
const AVAILABLE_FILTERS = [
  "Time Range",
  "Call ID",
  "Squads",
  "Phone Numbers",
  "Call Types",
  "Customer Phone Number",
  "Cost",
  "Duration",
  "Ended Reason",
  "Transcript",
  "Metadata",
  "Assistant Override Variable Values",
  "Transient Assistant Name",
  "Transient Squad Name",
  "Structured Output",
];

const DEFAULT_FILTERS = AVAILABLE_FILTERS.slice(0, 6);

const ALL_COLUMNS = [
  "Call ID",
  "Assistant / Squad",
  "Assistant Phone Number",
  "Customer Phone Number",
  "Version",
  "Type",
  "Ended Reason",
  "Structured Outputs",
  "Start Time",
  "Duration",
  "Cost",
];

/**
 * Relative column weights, sized to each header's own label so short ones like
 * Call ID and Cost don't claim the same track as "Customer Phone Number".
 */
const COLUMN_WIDTHS: Record<string, number> = {
  "Call ID": 105,
  "Assistant / Squad": 150,
  "Assistant Phone Number": 185,
  "Customer Phone Number": 185,
  Version: 85,
  Type: 85,
  "Ended Reason": 135,
  "Structured Outputs": 160,
  "Start Time": 185,
  Duration: 105,
  Cost: 80,
};

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

/* ------------------------------------------------------------------ */
/* Per-subtab configuration                                            */
/* ------------------------------------------------------------------ */

type SubtabConfig = {
  filters: string[];
  defaultFilters: string[];
  /** Columns offered in the gear menu. */
  columns: string[];
  defaultColumns: string[];
  /** A trailing column that is always rendered and never listed in the menu. */
  trailingColumn?: string;
  sortable: string[];
  defaultSort: { column: string; dir: "asc" | "desc" } | null;
  widths: Record<string, number>;
  quickRanges: string[];
  /** Pre-applied range label, as Chat ships with "Last 14 days" already set. */
  timeRangeDefault?: string;
  empty: { title: string; body?: string; icon: boolean };
};

const CHAT_COLUMNS = [
  "Chat ID",
  "Prev. Chat ID",
  "Session ID",
  "Message Count",
  "Input",
  "Output",
  "Cost",
  "Created At",
];

const SESSION_COLUMNS = [
  "Session ID",
  "Session Name",
  "Status",
  "Type",
  "Customer Phone Number",
  "Assistant Phone Number",
  "Created At",
  "Updated At",
];

/** Webhooks has its own layout, so it isn't driven by this table config. */
const SUBTAB_CONFIG: Record<Exclude<LogSubtab, "Webhooks">, SubtabConfig> = {
  Calls: {
    filters: AVAILABLE_FILTERS,
    defaultFilters: DEFAULT_FILTERS,
    columns: ALL_COLUMNS,
    defaultColumns: ALL_COLUMNS,
    sortable: ["Start Time", "Duration", "Cost"],
    defaultSort: { column: "Start Time", dir: "desc" },
    widths: COLUMN_WIDTHS,
    quickRanges: ["Today", "Last 24 hours", "Last 7 days", "Last 14 days"],
    empty: { title: "No call logs available", body: "There are no items to display at this time.", icon: true },
  },
  Chat: {
    filters: ["Time Range", "Chat ID", "Session ID", "Previous Chat ID"],
    defaultFilters: ["Time Range", "Chat ID", "Session ID"],
    columns: CHAT_COLUMNS,
    defaultColumns: CHAT_COLUMNS.filter((c) => c !== "Input" && c !== "Output"),
    trailingColumn: "Actions",
    sortable: ["Message Count", "Cost", "Created At"],
    defaultSort: { column: "Created At", dir: "desc" },
    widths: {
      "Chat ID": 170,
      "Prev. Chat ID": 170,
      "Session ID": 170,
      "Message Count": 150,
      Input: 120,
      Output: 120,
      Cost: 100,
      "Created At": 150,
      Actions: 100,
    },
    quickRanges: ["Today", "Last 24 hours", "Last 7 days", "Last 14 days", "Last 30 days"],
    timeRangeDefault: "Last 14 days",
    empty: { title: "No chats found.", icon: false },
  },
  Sessions: {
    filters: ["Time Range", "Session ID", "Customer Phone Number", "Session Name", "Phone Numbers"],
    defaultFilters: ["Time Range", "Session ID", "Customer Phone Number"],
    columns: SESSION_COLUMNS,
    defaultColumns: SESSION_COLUMNS,
    trailingColumn: "Actions",
    sortable: ["Created At", "Updated At"],
    defaultSort: { column: "Created At", dir: "desc" },
    widths: {
      "Session ID": 165,
      "Session Name": 175,
      Status: 130,
      Type: 100,
      "Customer Phone Number": 210,
      "Assistant Phone Number": 205,
      "Created At": 165,
      "Updated At": 165,
      Actions: 90,
    },
    quickRanges: ["Today", "Last 24 hours", "Last 7 days", "Last 14 days", "Last 30 days"],
    timeRangeDefault: "Last 14 days",
    empty: { title: "No sessions found.", icon: false },
  },
};

/** Every entry in the "Search webhook types..." list, in Acalys's own order. */
const WEBHOOK_TYPES = [
  "Assistant.speechstarted",
  "Conversation Update",
  "Function Call",
  "Function Call Result",
  "Hang",
  "Metadata",
  "Model Output",
  "Speech Update",
  "Status Update",
  "Transcript",
  "Tool Calls",
  "Tool Calls Result",
  "Tool.completed",
  "Transfer Update",
  "User Interrupted",
  "Voice Input",
  "Workflow.node.started",
  "Assistant.started",
  "End Of Call Report",
  "Phone Call Control",
  'Transcript[transcripttype="final"]',
  "Transfer Destination Request",
  "Handoff Destination Request",
  "Chat.created",
  "Chat.deleted",
  "Session.created",
  "Session.updated",
  "Session.deleted",
  "Call.artifact.upload",
  "Assistant Request",
  "Campaign.predial",
  "Campaign.started",
  "Contact.dispatched",
  "Contact.completed",
  "Contact.failed",
  "Contact.skipped",
  "Contact.predial Failed",
  "Campaign.ended",
  "Campaign.cancelled",
  "Campaign.archived",
];

/** Filters rendered as a single free-text popover rather than a checkbox list. */
const TEXT_FILTERS = new Set([
  "Call ID",
  "Chat ID",
  "Session ID",
  "Previous Chat ID",
  "Session Name",
]);

/** Filters that carry their own option list. */
const LIST_FILTER_OPTIONS: Record<string, { id: string; label: string }[]> = {
  Squads: SQUADS,
  "Call Types": CALL_TYPES.map((t) => ({ id: t, label: t })),
  "Phone Numbers": [],
  "Customer Phone Number": [],
};

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/* ------------------------------------------------------------------ */
/* Shared bits                                                         */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Time range picker                                                   */
/* ------------------------------------------------------------------ */

function monthGrid(year: number, month: number) {
  const first = new Date(year, month, 1);
  const start = new Date(year, month, 1 - first.getDay());
  return Array.from({ length: 42 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
}

function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function MonthCalendar({
  year,
  month,
  today,
  selected,
  onSelect,
}: {
  year: number;
  month: number;
  today: Date;
  selected: Date | null;
  onSelect: (d: Date) => void;
}) {
  return (
    <div className="w-[236px]">
      <div className="grid grid-cols-7 gap-y-1 text-center">
        {WEEKDAYS.map((d) => (
          <span key={d} className="text-xs text-white/40">
            {d}
          </span>
        ))}
        {monthGrid(year, month).map((d) => {
          const outside = d.getMonth() !== month;
          const isToday = sameDay(d, today);
          const isSelected = selected !== null && sameDay(d, selected);
          return (
            <button
              key={d.toISOString()}
              type="button"
              onClick={() => onSelect(d)}
              className={cn(
                "mx-auto flex h-7 w-7 cursor-pointer items-center justify-center rounded text-sm transition-colors",
                outside ? "text-white/25" : "text-white/85",
                isSelected ? "bg-teal-600 text-white" : "hover:bg-zinc-800",
                isToday && !isSelected && "border border-teal-500",
              )}
            >
              {d.getDate()}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function TimeSelect({ value, onChange, max, label }: { value: string; onChange: (v: string) => void; max: number; label: string }) {
  return (
    <div className="relative">
      <select
        value={value}
        aria-label={label}
        onChange={(e) => onChange(e.target.value)}
        className="h-8 w-[52px] cursor-pointer appearance-none rounded-md border border-zinc-700 bg-neutral-900 pl-2 pr-5 text-sm text-white outline-none focus-visible:border-teal-500"
      >
        {Array.from({ length: max + 1 }, (_, i) => String(i).padStart(2, "0")).map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-1.5 top-1/2 h-3 w-3 -translate-y-1/2 text-white/50" />
    </div>
  );
}

function TimeRangeFilter({
  quickRanges,
  defaultLabel,
}: {
  quickRanges: string[];
  defaultLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [quick, setQuick] = useState<string | null>(defaultLabel ?? null);
  const [anchor, setAnchor] = useState(() => new Date());
  const [selected, setSelected] = useState<Date | null>(null);
  const [startH, setStartH] = useState("00");
  const [startM, setStartM] = useState("00");
  const [endH, setEndH] = useState("23");
  const [endM, setEndM] = useState("59");
  const [applied, setApplied] = useState<string | null>(null);
  const ref = useDismiss(open, () => setOpen(false));

  const today = useMemo(() => new Date(), []);
  const nextMonth = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label="Time Range"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(TRIGGER_CLASS, "justify-start gap-2", (applied || quick) && "text-white")}
      >
        <Calendar className="h-4 w-4 shrink-0" />
        <span className="truncate">{applied ?? quick ?? "Time Range"}</span>
      </button>

      {open ? (
        <div className="absolute left-0 top-full z-50 mt-1 w-[520px] rounded-md border border-zinc-800 bg-neutral-900 shadow-2xl">
          <div className="flex gap-1 border-b border-zinc-800 px-3 py-2.5">
            {quickRanges.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => {
                  setQuick(r);
                  setSelected(null);
                }}
                className={cn(
                  "cursor-pointer rounded px-2.5 py-1 text-sm transition-colors",
                  quick === r ? "bg-zinc-800 text-teal-400" : "text-white/80 hover:bg-zinc-800",
                )}
              >
                {r}
              </button>
            ))}
          </div>

          <div className="px-4 py-3">
            {/* Arrows and both month labels share one row, so the calendar
                header reads "‹ July 2026   August 2026 ›" on a single line. */}
            <div className="relative mb-2 flex items-center gap-3">
              <button
                type="button"
                aria-label="Previous month"
                onClick={() => setAnchor(new Date(anchor.getFullYear(), anchor.getMonth() - 1, 1))}
                className="absolute left-0 flex h-6 w-6 cursor-pointer items-center justify-center rounded text-white/60 transition-colors hover:bg-zinc-800 hover:text-white"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="w-[236px] text-center text-sm font-medium text-white">
                {MONTH_NAMES[anchor.getMonth()]} {anchor.getFullYear()}
              </span>
              <span className="w-[236px] text-center text-sm font-medium text-white">
                {MONTH_NAMES[nextMonth.getMonth()]} {nextMonth.getFullYear()}
              </span>
              <button
                type="button"
                aria-label="Next month"
                onClick={() => setAnchor(new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1))}
                className="absolute right-0 flex h-6 w-6 cursor-pointer items-center justify-center rounded text-white/60 transition-colors hover:bg-zinc-800 hover:text-white"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
            <div className="flex justify-between gap-3">
              <MonthCalendar
                year={anchor.getFullYear()}
                month={anchor.getMonth()}
                today={today}
                selected={selected}
                onSelect={(d) => {
                  setSelected(d);
                  setQuick(null);
                }}
              />
              <MonthCalendar
                year={nextMonth.getFullYear()}
                month={nextMonth.getMonth()}
                today={today}
                selected={selected}
                onSelect={(d) => {
                  setSelected(d);
                  setQuick(null);
                }}
              />
            </div>
          </div>

          <div className="flex items-end gap-4 px-4 py-3">
            <div>
              <div className="mb-1 text-xs text-white/60">Start Time (GMT+5:30)</div>
              <div className="flex items-center gap-1">
                <TimeSelect label="Start hour" value={startH} onChange={setStartH} max={23} />
                <span className="text-white/40">:</span>
                <TimeSelect label="Start minute" value={startM} onChange={setStartM} max={59} />
              </div>
            </div>
            <div>
              <div className="mb-1 text-xs text-white/60">End Time (GMT+5:30)</div>
              <div className="flex items-center gap-1">
                <TimeSelect label="End hour" value={endH} onChange={setEndH} max={23} />
                <span className="text-white/40">:</span>
                <TimeSelect label="End minute" value={endM} onChange={setEndM} max={59} />
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                if (quick) setApplied(quick);
                else if (selected)
                  setApplied(
                    `${selected.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${startH}:${startM}–${endH}:${endM}`,
                  );
                setOpen(false);
              }}
              className="ml-auto cursor-pointer rounded-md bg-teal-700 px-4 py-1.5 text-sm font-medium text-white transition-colors hover:bg-teal-600"
            >
              Apply
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Single-value text filters                                           */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Toolbar menus                                                       */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */

/**
 * One subtab's filter bar + table. Mounted with `key={subtab}` so switching
 * tabs resets filters, columns, and sort to that tab's defaults.
 */
function LogTable({ config }: { config: SubtabConfig }) {
  const [activeFilters, setActiveFilters] = useState<string[]>(config.defaultFilters);
  const [columns, setColumns] = useState<string[]>(config.defaultColumns);
  const [rowsPerPage, setRowsPerPage] = useState("25");
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [sort, setSort] = useState(config.defaultSort);
  const [listValues, setListValues] = useState<Record<string, string[]>>({});

  const queryKey = JSON.stringify([config.empty.title, activeFilters, listValues, sort]);
  const loading = loadedKey !== queryKey;

  useEffect(() => {
    const timer = setTimeout(() => setLoadedKey(queryKey), 850);
    return () => clearTimeout(timer);
  }, [queryKey]);

  const visibleColumns = useMemo(() => {
    const shown = config.columns.filter((c) => columns.includes(c));
    return config.trailingColumn ? [...shown, config.trailingColumn] : shown;
  }, [config, columns]);

  /**
   * Columns share the row proportionally: each gets an `fr` weight from its
   * natural width but may shrink to ~55% of it, so a full-width table has no
   * scrollbar and a narrow one scrolls instead of squashing labels together.
   */
  const width = (c: string) => config.widths[c] ?? 150;
  const gridTemplate = `16px ${visibleColumns
    .map((c) => `minmax(${Math.round(width(c) * 0.55)}px, ${width(c)}fr)`)
    .join(" ")}`;
  const gridMinWidth =
    16 +
    visibleColumns.reduce((sum, c) => sum + Math.round(width(c) * 0.55), 0) +
    visibleColumns.length * 16;

  const toggleSort = (column: string) =>
    setSort((prev) =>
      prev && prev.column === column
        ? { column, dir: prev.dir === "asc" ? "desc" : "asc" }
        : { column, dir: "asc" as const },
    );

  const setListValue = (filter: string, next: string[]) =>
    setListValues((prev) => ({ ...prev, [filter]: next }));

  return (
    <>
      {/* Filter row */}
      <div className="flex flex-wrap items-end gap-x-3 gap-y-3 px-4 pt-4">
        {config.filters
          .filter((f) => activeFilters.includes(f))
          .map((f) => (
            <FilterSlot key={f} label={f}>
              {f === "Time Range" ? (
                <TimeRangeFilter
                  quickRanges={config.quickRanges}
                  defaultLabel={config.timeRangeDefault}
                />
              ) : TEXT_FILTERS.has(f) ? (
                <TextFilter label={f} />
              ) : (
                <MultiSelectFilter
                  label={f}
                  options={LIST_FILTER_OPTIONS[f] ?? []}
                  selected={listValues[f] ?? []}
                  onChange={(next) => setListValue(f, next)}
                  searchPlaceholder={
                    f === "Customer Phone Number" ? "Search or enter phone number" : "Search..."
                  }
                  emptyText="No results found."
                  footer={f === "Customer Phone Number" ? "Type any phone number to filter." : undefined}
                />
              )}
            </FilterSlot>
          ))}

        <div className="ml-auto flex shrink-0 items-center gap-2 pb-px">
          <ToolbarMenu
            icon={<ListFilter className="h-4 w-4" />}
            ariaLabel="Add filters"
            items={config.filters}
            checked={activeFilters}
            searchable="Search filters..."
            onToggle={(f) =>
              setActiveFilters((prev) => (prev.includes(f) ? prev.filter((x) => x !== f) : [...prev, f]))
            }
          />
          <ToolbarMenu
            icon={<Settings2 className="h-4 w-4" />}
            ariaLabel="Visible columns"
            heading="Visible columns"
            items={config.columns}
            checked={columns}
            onToggle={(c) =>
              setColumns((prev) => (prev.includes(c) ? prev.filter((x) => x !== c) : [...prev, c]))
            }
          />
        </div>
      </div>

      {/* Table */}
      <div className="mt-4 flex flex-1 flex-col overflow-hidden">
        <div className="overflow-x-auto">
          <div style={{ minWidth: gridMinWidth }}>
            <div
              style={{ gridTemplateColumns: gridTemplate }}
              className="grid items-center gap-4 border-y border-zinc-800 bg-black px-4 py-2.5"
            >
              <Checkbox on={false} />
              {visibleColumns.map((c) => {
                const label = c === "Start Time" ? "Start Time (GMT+5:30)" : c;
                if (!config.sortable.includes(c)) {
                  return (
                    <span key={c} className="min-w-0 truncate text-sm text-white/70">
                      {label}
                    </span>
                  );
                }
                const active = sort?.column === c;
                return (
                  <button
                    key={c}
                    type="button"
                    onClick={() => toggleSort(c)}
                    aria-label={`Sort by ${c}, currently ${
                      active ? (sort?.dir === "asc" ? "ascending" : "descending") : "unsorted"
                    }`}
                    className={cn(
                      "flex min-w-0 cursor-pointer items-center gap-1 text-left text-sm transition-colors hover:text-white",
                      active ? "text-white" : "text-white/70",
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
            {loading ? <TableSkeleton template={gridTemplate} count={visibleColumns.length} /> : null}
          </div>
        </div>

        {loading ? null : (
          <EmptyState title={config.empty.title} body={config.empty.body} icon={config.empty.icon} />
        )}
      </div>

      {/* Pagination */}
      <div className="mt-auto flex items-center justify-between border-t border-zinc-800 px-4 py-3">
        <span className="flex-1" />
        <span className="text-sm text-white/70">Page 1</span>
        <span className="flex flex-1 items-center justify-end gap-2">
          <span className="text-sm text-white/60">Rows per page</span>
          <RowsPerPageSelect value={rowsPerPage} onChange={setRowsPerPage} />
        </span>
      </div>
    </>
  );
}

function WebhookTextInput({ placeholder }: { placeholder: string }) {
  const [value, setValue] = useState("");
  return (
    <input
      value={value}
      onChange={(e) => setValue(e.target.value)}
      placeholder={placeholder}
      aria-label={placeholder}
      className="h-9 w-full rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-700 focus-visible:border-teal-500"
    />
  );
}

/**
 * Webhooks doesn't use the shared table shell: its filters are always visible
 * inline controls with a Reset, and results sit in a bordered card rather than
 * a paginated grid.
 */
function WebhooksPanel() {
  const [resetKey, setResetKey] = useState(0);
  const [types, setTypes] = useState<string[]>([]);
  const [phoneNumbers, setPhoneNumbers] = useState<string[]>([]);
  const [squads, setSquads] = useState<string[]>([]);
  const [columnSearch, setColumnSearch] = useState("");

  const reset = () => {
    setTypes([]);
    setPhoneNumbers([]);
    setSquads([]);
    setColumnSearch("");
    // Remounts the uncontrolled text inputs so they clear too.
    setResetKey((k) => k + 1);
  };

  return (
    <div className="px-4 pt-4">
      <div className="flex flex-wrap items-end gap-3">
        <FilterSlot label="ID" width={218}>
          <WebhookTextInput key={`id-${resetKey}`} placeholder="Enter Webhook Log ID" />
        </FilterSlot>

        <FilterSlot label="Webhook Type" width={175}>
          <MultiSelectFilter
            label="Webhook Type"
            options={WEBHOOK_TYPES.map((t) => ({ id: t, label: t }))}
            selected={types}
            onChange={setTypes}
            searchPlaceholder="Search webhook types..."
          />
        </FilterSlot>

        <FilterSlot label="Phone Number" width={175}>
          <MultiSelectFilter
            label="Phone Number"
            options={[]}
            selected={phoneNumbers}
            onChange={setPhoneNumbers}
            searchPlaceholder="Search phone numbers..."
          />
        </FilterSlot>

        <FilterSlot label="Squad" width={175}>
          <MultiSelectFilter
            label="Squad"
            options={SQUADS}
            selected={squads}
            onChange={setSquads}
            searchPlaceholder="Search squads..."
          />
        </FilterSlot>

        <FilterSlot label="Call ID" width={218}>
          <WebhookTextInput key={`call-${resetKey}`} placeholder="Enter Call ID" />
        </FilterSlot>

        <FilterSlot label="HTTP Code" width={218}>
          <WebhookTextInput key={`http-${resetKey}`} placeholder="Enter HTTP Code" />
        </FilterSlot>

        <button
          type="button"
          onClick={reset}
          className="h-9 shrink-0 cursor-pointer rounded-md border border-zinc-800 bg-neutral-900 px-4 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
        >
          Reset
        </button>
      </div>

      <input
        value={columnSearch}
        onChange={(e) => setColumnSearch(e.target.value)}
        placeholder="Search all columns..."
        aria-label="Search all columns"
        className="mt-4 h-9 w-[300px] rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-700 focus-visible:border-teal-500"
      />

      <div className="mt-4 flex min-h-[400px] flex-col items-center justify-center rounded-xl border border-zinc-800 px-6 py-16">
        <ZoomIn className="h-10 w-10 text-zinc-600" strokeWidth={1.5} />
        <p className="mt-5 text-base font-semibold text-white">No results found in this batch of logs.</p>
        <p className="mt-1 max-w-[380px] text-center text-sm text-white/50">
          You can load another batch of logs and see if you can find what you are looking for.
        </p>
      </div>
    </div>
  );
}

export function AssistantLogsTab({ assistantId }: { assistantId: string }) {
  const [subtab, setSubtab] = useState<LogSubtab>("Calls");

  return (
    <div className="flex h-full flex-col" data-assistant-id={assistantId}>
      {/* Sub-tabs. Search lives in the editor tab bar above, not here. */}
      <div className="flex items-center px-4 pt-4">
        <div className="flex gap-1 rounded-lg border border-zinc-800 bg-neutral-900 p-1">
          {LOG_SUBTABS.map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setSubtab(t)}
              className={cn(
                "cursor-pointer rounded-md px-3.5 py-1.5 text-sm transition-colors",
                subtab === t ? "bg-black font-medium text-white" : "text-white/60 hover:text-white",
              )}
            >
              {t}
            </button>
          ))}
        </div>
      </div>

      {subtab === "Webhooks" ? (
        <WebhooksPanel />
      ) : (
        <LogTable key={subtab} config={SUBTAB_CONFIG[subtab]} />
      )}
    </div>
  );
}
