"use client";

/**
 * Webhooks tab. Unlike the other tabs its filters are always-visible inline
 * fields with a Reset, and the results sit inside a bordered card — the layout
 * the live dashboard uses for webhook delivery logs.
 */

import { useMemo, useState } from "react";
import type { WebhookLogRow } from "@/types/acalys-logs";
import { inRange, matchesText, ownedBy, useLogFilters } from "@/features/logs/use-logs";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import { LOG_SQUADS, getWebhookLogs } from "./logs-data";
import { LogsDataTable, type LogColumn } from "./LogsDataTable";
import { FilterSlot, MultiSelectFilter } from "./log-primitives";
import { HttpCodeChip, IdCell, NumberCell, OwnerCell, TimeCell } from "./log-cells";

const COLUMNS: LogColumn<WebhookLogRow>[] = [
  { key: "ID", width: 130, render: (row) => <IdCell value={row.shortId} title={row.id} /> },
  { key: "Webhook Type", width: 175, render: (row) => <span className="block truncate text-sm text-white/85">{row.type}</span> },
  { key: "Assistant / Squad", width: 175, render: (row) => <OwnerCell owner={row.owner} /> },
  { key: "Call ID", width: 120, render: (row) => <IdCell value={row.callShortId} title={row.callId} /> },
  {
    key: "HTTP Code",
    width: 110,
    sortValue: (row) => row.httpCode,
    render: (row) => <HttpCodeChip code={row.httpCode} />,
  },
  {
    key: "Latency",
    width: 100,
    sortValue: (row) => row.latencyMs,
    render: (row) => <NumberCell value={`${row.latencyMs} ms`} />,
  },
  {
    key: "Created At",
    width: 165,
    sortValue: (row) => Date.parse(row.createdAt),
    render: (row) => <TimeCell value={row.createdAt} />,
  },
];

const COLUMN_KEYS = COLUMNS.map((c) => c.key);

/** Bare text input used by the inline Webhooks fields. */
function InlineInput({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  return (
    <input
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      aria-label={placeholder}
      className="h-9 w-full rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-700 focus-visible:border-teal-500"
    />
  );
}

export function WebhooksLogsPanel() {
  const filters = useLogFilters({
    defaultPreset: "7d",
    defaultActiveFilters: [],
    defaultColumns: COLUMN_KEYS,
  });

  const [id, setId] = useState("");
  const [types, setTypes] = useState<string[]>([]);
  const [squads, setSquads] = useState<string[]>([]);
  const [callId, setCallId] = useState("");
  const [httpCode, setHttpCode] = useState("");
  const [search, setSearch] = useState("");

  const allRows = getWebhookLogs();

  const typeOptions = useMemo(() => {
    const seen = new Set(allRows.map((row) => row.type));
    return [...seen].sort().map((t) => ({ id: t, label: t }));
  }, [allRows]);

  const selectedOwners = useMemo(() => [...filters.owners, ...squads], [filters.owners, squads]);

  const rows = useMemo(
    () =>
      allRows.filter((row) => {
        // "Search all columns" runs over everything the row renders.
        const haystack = [row.shortId, row.type, row.owner.name, row.callShortId, String(row.httpCode)].join(" ");
        return (
          inRange(row.createdAt, filters.range) &&
          ownedBy(row.owner, selectedOwners) &&
          (matchesText(row.id, id) || matchesText(row.shortId, id)) &&
          (types.length === 0 || types.includes(row.type)) &&
          (matchesText(row.callId, callId) || matchesText(row.callShortId, callId)) &&
          matchesText(String(row.httpCode), httpCode) &&
          matchesText(haystack, search)
        );
      }),
    [allRows, filters.range, selectedOwners, id, types, callId, httpCode, search],
  );

  const reset = () => {
    setId("");
    setTypes([]);
    setSquads([]);
    setCallId("");
    setHttpCode("");
    setSearch("");
    filters.setOwners([]);
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden px-4 pt-4">
      <div className="flex flex-wrap items-end gap-3">
        <FilterSlot label="ID" width={218}>
          <InlineInput value={id} onChange={setId} placeholder="Enter Webhook Log ID" />
        </FilterSlot>

        <FilterSlot label="Webhook Type" width={175}>
          <MultiSelectFilter
            label="Webhook Type"
            options={typeOptions}
            selected={types}
            onChange={setTypes}
            searchPlaceholder="Search webhook types..."
          />
        </FilterSlot>

        <FilterSlot label="Assistants" width={175}>
          <MultiSelectFilter
            label="Assistants"
            options={METRICS_ASSISTANTS.map((a) => ({ id: a.id, label: a.name }))}
            selected={filters.owners}
            onChange={filters.setOwners}
            searchPlaceholder="Search assistants..."
            emptyText="No results found."
          />
        </FilterSlot>

        <FilterSlot label="Squad" width={175}>
          <MultiSelectFilter
            label="Squad"
            options={LOG_SQUADS.map((s) => ({ id: s.id, label: s.name }))}
            selected={squads}
            onChange={setSquads}
            searchPlaceholder="Search squads..."
          />
        </FilterSlot>

        <FilterSlot label="Call ID" width={200}>
          <InlineInput value={callId} onChange={setCallId} placeholder="Enter Call ID" />
        </FilterSlot>

        <FilterSlot label="HTTP Code" width={160}>
          <InlineInput value={httpCode} onChange={setHttpCode} placeholder="Enter HTTP Code" />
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
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="Search all columns..."
        aria-label="Search all columns"
        className="mt-4 h-9 w-[300px] shrink-0 rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-700 focus-visible:border-teal-500"
      />

      <div className="mb-4 mt-4 flex min-h-[420px] flex-1 flex-col overflow-hidden rounded-xl border border-zinc-800">
        <LogsDataTable
          rows={rows}
          columns={COLUMNS}
          visibleKeys={filters.columns}
          rowKey={(row) => row.id}
          defaultSort={{ key: "Created At", dir: "desc" }}
          empty={{
            title: "No results found in this batch of logs.",
            body: "You can load another batch of logs and see if you can find what you are looking for.",
            icon: true,
          }}
        />
      </div>
    </div>
  );
}
