"use client";

/** Sessions tab: web and phone sessions across the account. */

import { useMemo, useState } from "react";
import type { SessionLogRow } from "@/types/acalys-logs";
import { inRange, matchesText, ownedBy, useLogFilters } from "@/features/logs/use-logs";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import { RangePicker } from "@/components/dashboard/RangePicker";
import { getSessionLogs } from "./logs-data";
import { LogsFilterRow } from "./LogsFilterRow";
import { LogsDataTable, type LogColumn } from "./LogsDataTable";
import { MultiSelectFilter, TextFilter } from "./log-primitives";
import { IdCell, MutedCell, OwnerCell, RowActions, StatusChip, TimeCell } from "./log-cells";

const FILTERS = ["Time Range", "Assistants", "Session ID", "Customer Phone Number", "Session Name"];
const DEFAULT_FILTERS = ["Time Range", "Assistants", "Session ID", "Customer Phone Number"];

const COLUMNS: LogColumn<SessionLogRow>[] = [
  { key: "Session ID", width: 150, render: (row) => <IdCell value={row.shortId} title={row.id} /> },
  { key: "Session Name", width: 170, render: (row) => <MutedCell value={row.name} /> },
  { key: "Status", width: 120, render: (row) => <StatusChip status={row.status} /> },
  { key: "Assistant / Squad", width: 175, render: (row) => <OwnerCell owner={row.owner} /> },
  { key: "Type", width: 95, render: (row) => <MutedCell value={row.type} /> },
  { key: "Customer Phone Number", width: 190, render: (row) => <MutedCell value={row.customerPhone} /> },
  { key: "Assistant Phone Number", width: 190, render: (row) => <MutedCell value={row.assistantPhone} /> },
  {
    key: "Created At",
    width: 165,
    sortValue: (row) => Date.parse(row.createdAt),
    render: (row) => <TimeCell value={row.createdAt} />,
  },
  {
    key: "Updated At",
    width: 165,
    sortValue: (row) => Date.parse(row.updatedAt),
    render: (row) => <TimeCell value={row.updatedAt} />,
  },
];

const COLUMN_KEYS = COLUMNS.map((c) => c.key);

const ACTIONS_COLUMN: LogColumn<SessionLogRow> = {
  key: "Actions",
  width: 90,
  align: "right",
  render: () => <RowActions />,
};

export function SessionsLogsPanel() {
  const filters = useLogFilters({
    defaultPreset: "14d",
    defaultActiveFilters: DEFAULT_FILTERS,
    defaultColumns: COLUMN_KEYS,
  });

  const [sessionId, setSessionId] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [sessionName, setSessionName] = useState("");

  const allRows = getSessionLogs();

  const rows = useMemo(
    () =>
      allRows.filter(
        (row) =>
          inRange(row.createdAt, filters.range) &&
          ownedBy(row.owner, filters.owners) &&
          (matchesText(row.id, sessionId) || matchesText(row.shortId, sessionId)) &&
          matchesText(row.customerPhone, customerPhone) &&
          matchesText(row.name, sessionName),
      ),
    [allRows, filters.range, filters.owners, sessionId, customerPhone, sessionName],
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
      case "Session ID":
        return <TextFilter label="Session ID" value={sessionId} onChange={setSessionId} />;
      case "Customer Phone Number":
        return <TextFilter label="Customer Phone Number" value={customerPhone} onChange={setCustomerPhone} />;
      case "Session Name":
        return <TextFilter label="Session Name" value={sessionName} onChange={setSessionName} />;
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
        defaultSort={{ key: "Created At", dir: "desc" }}
        trailingColumn={ACTIONS_COLUMN}
        empty={{ title: "No sessions found.", icon: false }}
      />
    </>
  );
}
