"use client";

/**
 * The Create Insight dialog.
 *
 * Left half builds the query, right half previews it. The preview reports "No
 * data available" for every configuration: this frontend has no query engine
 * behind the builder, and showing invented bars would be worse than showing the
 * honest empty state the live dialog shows for an account with no calls.
 */

import { useEffect, useState } from "react";
import { Calendar, Copy, Filter, Info, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Toggle } from "../assistants/panel-primitives";
import { FilterSelect } from "@/components/dashboard/FilterSelect";
import { MultiSelect } from "@/components/dashboard/MultiSelect";
import {
  BOARD_TABLES,
  BUCKET_OPTIONS,
  CHART_TYPES,
  FILTER_FIELDS,
  FILTER_FIELDS_HEADING,
  FILTER_OPERATORS,
  GROUP_BY_OPTIONS,
  OPERATIONS,
  RANGE_OPTIONS,
  REFRESH_OPTIONS,
  columnsFor,
  filterValueOptions,
  filterValuePlaceholder,
} from "./board-options";
import {
  emptyInsight,
  newFilter,
  newQuery,
  nextQueryName,
  type ChartType,
  type Insight,
  type InsightQuery,
} from "@/types/acalys-board";

export function CreateInsightModal({
  onClose,
  onSubmit,
  initial,
}: {
  onClose: () => void;
  onSubmit: (insight: Insight) => void;
  /** Present when editing an existing widget; absent when creating one. */
  initial?: Insight;
}) {
  /* Copied once into local state, so abandoning the dialog with Cancel or
   * Escape leaves the widget on the board untouched. */
  const [insight, setInsight] = useState<Insight>(() => initial ?? emptyInsight());
  const editing = initial !== undefined;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const set = <K extends keyof Insight>(key: K, value: Insight[K]) =>
    setInsight((prev) => ({ ...prev, [key]: value }));

  const patchQuery = (id: string, updates: Partial<InsightQuery>) =>
    setInsight((prev) => ({
      ...prev,
      queries: prev.queries.map((q) => (q.id === id ? { ...q, ...updates } : q)),
    }));

  const named = insight.name.trim() !== "";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={editing ? "Edit Insight" : "Create Insight"}
        onClick={(e) => e.stopPropagation()}
        className="modal-rise-in flex h-[86vh] max-h-[900px] w-full max-w-[1500px] flex-col overflow-hidden rounded-xl border border-zinc-800 bg-neutral-950 shadow-2xl"
      >
        <div className="flex shrink-0 items-center gap-3 px-6 py-5">
          <h2 className="text-lg font-semibold text-white">
            {editing ? "Edit Insight" : "Create Insight"}
          </h2>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="ml-auto flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 gap-5 px-6 pb-2">
          {/* Builder */}
          <div className="hide-scrollbar w-[46%] shrink-0 overflow-y-auto rounded-lg border border-zinc-800 p-5">
            <label htmlFor="insight-name" className="mb-2 block text-sm font-medium text-white">
              Insight Name <span className="text-red-500">*</span>
            </label>
            <input
              id="insight-name"
              autoFocus
              value={insight.name}
              onChange={(e) => set("name", e.target.value)}
              onFocus={(e) => e.target.select()}
              className="h-10 w-full rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white outline-none transition-colors placeholder:text-zinc-500 hover:border-zinc-700 focus:border-teal-500/60"
            />

            <div className="mt-7 flex items-center gap-3">
              <h3 className="text-base font-semibold text-white">Queries</h3>
              <div className="ml-auto flex items-center gap-2">
                <span className="text-sm text-white/70">Enable formula mode</span>
                <Toggle
                  on={insight.formulaMode}
                  onChange={(v) => set("formulaMode", v)}
                  label="Enable formula mode"
                />
                <span title="Combine queries with an expression, e.g. A / B">
                  <Info className="h-4 w-4 text-white/40" />
                </span>
              </div>
            </div>

            {insight.queries.map((query) => (
              <QueryBlock
                key={query.id}
                query={query}
                removable={insight.queries.length > 1}
                onChange={(updates) => patchQuery(query.id, updates)}
                onDuplicate={() =>
                  setInsight((prev) => ({
                    ...prev,
                    queries: [
                      ...prev.queries,
                      {
                        ...query,
                        id: crypto.randomUUID(),
                        name: nextQueryName(prev.queries.map((q) => q.name)),
                        filters: query.filters.map((f) => ({ ...f, id: crypto.randomUUID() })),
                      },
                    ],
                  }))
                }
                onRemove={() =>
                  setInsight((prev) => ({
                    ...prev,
                    queries: prev.queries.filter((q) => q.id !== query.id),
                  }))
                }
              />
            ))}

            <button
              type="button"
              onClick={() =>
                setInsight((prev) => ({
                  ...prev,
                  queries: [...prev.queries, newQuery(nextQueryName(prev.queries.map((q) => q.name)))],
                }))
              }
              className="mt-4 flex cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-sm text-white/80 transition-colors hover:text-white"
            >
              <Plus className="h-4 w-4" />
              Add Query
            </button>

            <h3 className="mt-7 text-base font-semibold text-white">Group By</h3>
            <div className="mt-3">
              <MultiSelect
                value={insight.groupBy}
                options={GROUP_BY_OPTIONS}
                onChange={(v) => set("groupBy", v)}
              />
            </div>
          </div>

          {/* Preview */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-zinc-800">
            <div className="flex shrink-0 flex-wrap items-center gap-3 p-4">
              <FilterSelect
                value={insight.range}
                options={RANGE_OPTIONS}
                placeholder="Range"
                clearable={false}
                onChange={(v) => v && set("range", v)}
                className="w-[200px]"
                icon={<Calendar className="h-3.5 w-3.5 shrink-0 text-white/60" />}
              />
              <span className="shrink-0 text-sm text-white/70">grouped by</span>
              <FilterSelect
                value={insight.bucket}
                options={BUCKET_OPTIONS}
                placeholder="Days"
                clearable={false}
                onChange={(v) => v && set("bucket", v)}
                className="w-[120px]"
              />
              <button
                type="button"
                aria-label="Refresh preview"
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-teal-400/80 transition-colors hover:bg-white/5 hover:text-teal-300"
              >
                <RefreshCw className="h-4 w-4" />
              </button>
              <FilterSelect
                value={insight.refresh}
                options={REFRESH_OPTIONS}
                placeholder="Auto"
                clearable={false}
                onChange={(v) => v && set("refresh", v)}
                className="w-[110px]"
              />
              <FilterSelect
                value={insight.chart}
                options={CHART_TYPES}
                placeholder="Bar"
                clearable={false}
                onChange={(v) => v && set("chart", v as ChartType)}
                className="w-[130px]"
                align="right"
              />
            </div>

            <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
              <p className="text-xl font-semibold text-white/45">No data available</p>
              <p className="mt-2 text-sm text-white/35">No data is available for this time period.</p>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-3 border-t border-zinc-800 px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            className="h-10 cursor-pointer rounded-md border border-zinc-700 px-5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!named}
            onClick={() => {
              onSubmit(insight);
              onClose();
            }}
            className="h-10 cursor-pointer rounded-md bg-teal-600 px-6 text-sm font-semibold text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {editing ? "Save" : "Create"}
          </button>
        </div>
      </div>
    </div>
  );
}

function QueryBlock({
  query,
  removable,
  onChange,
  onDuplicate,
  onRemove,
}: {
  query: InsightQuery;
  removable: boolean;
  onChange: (updates: Partial<InsightQuery>) => void;
  onDuplicate: () => void;
  onRemove: () => void;
}) {
  const columns = columnsFor(query.table);

  return (
    <div className="mt-5">
      <label className="mb-2 block text-sm font-medium text-white">Query Name</label>
      <div className="flex items-center gap-2">
        <input
          value={query.name}
          onChange={(e) => onChange({ name: e.target.value })}
          aria-label="Query name"
          className="h-10 w-[190px] rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white outline-none transition-colors hover:border-zinc-700 focus:border-teal-500/60"
        />
        {removable ? (
          <button
            type="button"
            aria-label={`Remove query ${query.name}`}
            onClick={onRemove}
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        ) : null}
      </div>

      <div className="mt-4 flex items-end gap-3">
        <div className="w-[190px]">
          <span className="mb-2 block text-sm font-medium text-white">Table</span>
          <FilterSelect
            value={query.table}
            options={BOARD_TABLES}
            placeholder="Table"
            clearable={false}
            triggerClassName="h-10"
            onChange={(v) => {
              if (!v) return;
              // Columns differ per table, so reset to that table's first one.
              const next = columnsFor(v);
              onChange({ table: v as InsightQuery["table"], column: next[0].id });
            }}
          />
        </div>

        <div className="min-w-0 flex-1">
          <span className="mb-2 block text-sm font-medium text-white">Column</span>
          <FilterSelect
            value={query.column}
            options={columns}
            placeholder="Column"
            clearable={false}
            triggerClassName="h-10"
            onChange={(v) => v && onChange({ column: v })}
          />
        </div>

        <div className="w-[170px]">
          <span className="mb-2 block text-sm font-medium text-white">Operation</span>
          <FilterSelect
            value={query.operation}
            options={OPERATIONS}
            placeholder="Operation"
            clearable={false}
            triggerClassName="h-10"
            onChange={(v) => v && onChange({ operation: v })}
          />
        </div>

        <button
          type="button"
          aria-label={query.filtersOpen ? "Hide filters" : "Add filter"}
          aria-pressed={query.filtersOpen}
          onClick={() =>
            onChange(
              query.filtersOpen
                ? { filtersOpen: false }
                : // Opening with nothing there starts the first filter for you.
                  { filtersOpen: true, filters: query.filters.length ? query.filters : [newFilter()] },
            )
          }
          className={cn(
            "relative flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors",
            query.filtersOpen
              ? "bg-blue-600/80 text-white hover:bg-blue-600"
              : "text-white/50 hover:bg-white/5 hover:text-white",
          )}
        >
          <Filter className="h-4 w-4" />
          {query.filters.length > 0 ? (
            <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-blue-500 px-1 text-[10px] font-semibold text-white">
              {query.filters.length}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          aria-label={`Duplicate query ${query.name}`}
          onClick={onDuplicate}
          className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-white"
        >
          <Copy className="h-4 w-4" />
        </button>
      </div>

      {query.filtersOpen ? (
        <div className="mt-3">
          {query.filters.map((filter, index) => (
            <div key={filter.id} className="mb-3 flex items-center gap-2">
              <span className="w-[70px] shrink-0 text-sm text-white/60">
                {index === 0 ? "↳ Where" : "and"}
              </span>
              <FilterSelect
                value={filter.field}
                options={FILTER_FIELDS}
                placeholder="Field"
                heading={FILTER_FIELDS_HEADING}
                clearable={false}
                className="w-[185px]"
                triggerClassName="h-10"
                onChange={(v) =>
                  v &&
                  onChange({
                    // A new field invalidates whatever value was picked.
                    filters: query.filters.map((f) =>
                      f.id === filter.id ? { ...f, field: v, value: "" } : f,
                    ),
                  })
                }
              />
              <FilterSelect
                value={filter.operator}
                options={FILTER_OPERATORS}
                placeholder="Operator"
                clearable={false}
                className="w-[150px]"
                triggerClassName="h-10"
                onChange={(v) =>
                  v &&
                  onChange({
                    filters: query.filters.map((f) =>
                      f.id === filter.id ? { ...f, operator: v } : f,
                    ),
                  })
                }
              />
              <FilterSelect
                value={filter.value || null}
                options={filterValueOptions(filter.field)}
                placeholder={filterValuePlaceholder(filter.field)}
                className="min-w-0 flex-1"
                triggerClassName="h-10"
                onChange={(v) =>
                  onChange({
                    filters: query.filters.map((f) =>
                      f.id === filter.id ? { ...f, value: v ?? "" } : f,
                    ),
                  })
                }
              />
              <button
                type="button"
                aria-label="Remove filter"
                onClick={() =>
                  onChange({ filters: query.filters.filter((f) => f.id !== filter.id) })
                }
                className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-rose-400/70 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}

          <button
            type="button"
            onClick={() => onChange({ filters: [...query.filters, newFilter()] })}
            className="ml-[14px] flex cursor-pointer items-center gap-2 py-1 text-sm text-white/80 transition-colors hover:text-white"
          >
            <Plus className="h-4 w-4" />
            Add filter
          </button>
        </div>
      ) : null}
    </div>
  );
}
