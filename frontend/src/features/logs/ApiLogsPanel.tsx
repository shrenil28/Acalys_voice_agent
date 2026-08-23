"use client";

/**
 * API tab: every request made against the account — the writes that placed calls
 * and the reads the dashboard makes on its own. Org-scoped requests have no
 * owner, so the Assistant / Squad column shows a dash for those rows.
 */

import { useMemo, useState } from "react";
import { API_METHODS, API_RESOURCES, type ApiLogRow } from "@/types/acalys-logs";
import { inRange, matchesText, ownedBy, useLogFilters } from "@/features/logs/use-logs";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import { RangePicker } from "@/components/dashboard/RangePicker";
import { LOG_SQUADS, getApiLogs } from "./logs-data";
import { LogsFilterRow } from "./LogsFilterRow";
import { LogsDataTable, type LogColumn } from "./LogsDataTable";
import { MultiSelectFilter, TextFilter } from "./log-primitives";
import { HttpCodeChip, IdCell, MethodChip, MutedCell, NumberCell, OwnerCell, TimeCell } from "./log-cells";

const FILTERS = [
  "Time Range",
  "Assistants",
  "Squads",
  "Resource",
  "Request Method",
  "Status Code",
  "Path",
];

const DEFAULT_FILTERS = ["Time Range", "Assistants", "Resource", "Request Method", "Status Code"];

const COLUMNS: LogColumn<ApiLogRow>[] = [
  {
    key: "Time",
    header: "Time (UTC)",
    width: 175,
    sortValue: (row) => Date.parse(row.createdAt),
    render: (row) => <TimeCell value={row.createdAt} />,
  },
  { key: "Resource", width: 120, render: (row) => <MutedCell value={row.resource} /> },
  { key: "Path", width: 190, render: (row) => <IdCell value={row.path} title={row.path} /> },
  {
    key: "Assistant / Squad",
    width: 175,
    render: (row) => (row.owner ? <OwnerCell owner={row.owner} /> : <MutedCell value={null} />),
  },
  {
    key: "Duration",
    width: 100,
    sortValue: (row) => row.durationSec,
    render: (row) => <NumberCell value={row.durationSec.toFixed(2)} />,
  },
  { key: "Request Method", width: 130, render: (row) => <MethodChip method={row.method} /> },
  {
    key: "Status",
    width: 100,
    sortValue: (row) => row.status,
    render: (row) => <HttpCodeChip code={row.status} />,
  },
  {
    key: "Response Size",
    width: 130,
    sortValue: (row) => row.responseBytes,
    render: (row) => <NumberCell value={`${(row.responseBytes / 1024).toFixed(1)} KB`} />,
  },
  { key: "Request ID", width: 120, render: (row) => <IdCell value={row.shortId} title={row.id} /> },
];

const COLUMN_KEYS = COLUMNS.map((c) => c.key);
/** Response size and request id are available but off by default. */
const DEFAULT_COLUMNS = COLUMN_KEYS.filter((key) => key !== "Response Size" && key !== "Request ID");

/** The status codes the log actually contains, so the filter has no dead rows. */
const STATUS_CODES = ["200", "201", "401", "404", "500"];

export function ApiLogsPanel() {
  const filters = useLogFilters({
    defaultPreset: "7d",
    defaultActiveFilters: DEFAULT_FILTERS,
    defaultColumns: DEFAULT_COLUMNS,
  });

  const [squads, setSquads] = useState<string[]>([]);
  const [resources, setResources] = useState<string[]>([]);
  const [methods, setMethods] = useState<string[]>([]);
  const [statuses, setStatuses] = useState<string[]>([]);
  const [path, setPath] = useState("");

  const allRows = getApiLogs();
  const selectedOwners = useMemo(() => [...filters.owners, ...squads], [filters.owners, squads]);

  const rows = useMemo(
    () =>
      allRows.filter(
        (row) =>
          inRange(row.createdAt, filters.range) &&
          // Org-level requests have no owner, so an owner filter excludes them.
          (selectedOwners.length === 0 ? true : row.owner !== null && ownedBy(row.owner, selectedOwners)) &&
          (resources.length === 0 || resources.includes(row.resource)) &&
          (methods.length === 0 || methods.includes(row.method)) &&
          (statuses.length === 0 || statuses.includes(String(row.status))) &&
          matchesText(row.path, path),
      ),
    [allRows, filters.range, selectedOwners, resources, methods, statuses, path],
  );

  const control = (name: string) => {
    switch (name) {
      case "Time Range":
        return (
          <RangePicker
            preset={filters.preset}
            label={filters.presetLabel}
            range={filters.range}
            onPreset={filters.setPreset}
            onCustom={filters.applyCustomRange}
            align="left"
            triggerClassName="min-w-0 w-full"
          />
        );
      case "Assistants":
        return (
          <MultiSelectFilter
            label="Assistants"
            options={METRICS_ASSISTANTS.map((a) => ({ id: a.id, label: a.name }))}
            selected={filters.owners}
            onChange={filters.setOwners}
            searchPlaceholder="Search assistants..."
            emptyText="No results found."
          />
        );
      case "Squads":
        return (
          <MultiSelectFilter
            label="Squads"
            options={LOG_SQUADS.map((s) => ({ id: s.id, label: s.name }))}
            selected={squads}
            onChange={setSquads}
            searchPlaceholder="Search squads..."
          />
        );
      case "Resource":
        return (
          <MultiSelectFilter
            label="Resource"
            options={API_RESOURCES.map((r) => ({ id: r, label: r }))}
            selected={resources}
            onChange={setResources}
          />
        );
      case "Request Method":
        return (
          <MultiSelectFilter
            label="Request Method"
            options={API_METHODS.map((m) => ({ id: m, label: m }))}
            selected={methods}
            onChange={setMethods}
          />
        );
      case "Status Code":
        return (
          <MultiSelectFilter
            label="Status Code"
            options={STATUS_CODES.map((c) => ({ id: c, label: c }))}
            selected={statuses}
            onChange={setStatuses}
          />
        );
      case "Path":
        return <TextFilter label="Path" value={path} onChange={setPath} />;
      default:
        return null;
    }
  };

  return (
    <>
      <LogsFilterRow
        available={FILTERS}
        active={filters.activeFilters}
        onToggleFilter={filters.toggleFilter}
        columns={COLUMN_KEYS}
        visibleColumns={filters.columns}
        onToggleColumn={filters.toggleColumn}
        render={control}
      />
      <LogsDataTable
        rows={rows}
        columns={COLUMNS}
        visibleKeys={filters.columns}
        rowKey={(row) => row.id}
        defaultSort={{ key: "Time", dir: "desc" }}
        empty={{
          title: "No API requests in this window.",
          body: "Requests made against your account appear here within a few seconds.",
          icon: true,
        }}
      />
    </>
  );
}
