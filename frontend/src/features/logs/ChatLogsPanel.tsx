"use client";

/** Chat tab: chats across every assistant, with the owner column and filter. */

import { useMemo, useState } from "react";
import type { ChatLogRow } from "@/types/acalys-logs";
import { inRange, matchesText, ownedBy, useLogFilters } from "@/features/logs/use-logs";
import { formatCurrency } from "../metrics/metrics-aggregate";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import { RangePicker } from "@/components/dashboard/RangePicker";
import { getChatLogs } from "./logs-data";
import { LogsFilterRow } from "./LogsFilterRow";
import { LogsDataTable, type LogColumn } from "./LogsDataTable";
import { MultiSelectFilter, TextFilter } from "./log-primitives";
import { IdCell, NumberCell, OwnerCell, RowActions, TimeCell } from "./log-cells";
import { shortenId } from "@/lib/seeded-random";

const FILTERS = ["Time Range", "Assistants", "Chat ID", "Session ID", "Previous Chat ID"];
const DEFAULT_FILTERS = ["Time Range", "Assistants", "Chat ID", "Session ID"];

const COLUMNS: LogColumn<ChatLogRow>[] = [
  { key: "Chat ID", width: 150, render: (row) => <IdCell value={row.shortId} title={row.id} /> },
  {
    key: "Prev. Chat ID",
    width: 150,
    render: (row) => <IdCell value={row.previousChatId ? shortenId(row.previousChatId) : "-"} title={row.previousChatId ?? undefined} />,
  },
  { key: "Session ID", width: 150, render: (row) => <IdCell value={shortenId(row.sessionId)} title={row.sessionId} /> },
  { key: "Assistant / Squad", width: 175, render: (row) => <OwnerCell owner={row.owner} /> },
  {
    key: "Message Count",
    width: 140,
    sortValue: (row) => row.messageCount,
    render: (row) => <NumberCell value={String(row.messageCount)} />,
  },
  {
    key: "Input",
    width: 110,
    sortValue: (row) => row.inputTokens,
    render: (row) => <NumberCell value={row.inputTokens.toLocaleString("en-US")} />,
  },
  {
    key: "Output",
    width: 110,
    sortValue: (row) => row.outputTokens,
    render: (row) => <NumberCell value={row.outputTokens.toLocaleString("en-US")} />,
  },
  {
    key: "Cost",
    width: 100,
    sortValue: (row) => row.cost,
    render: (row) => <NumberCell value={formatCurrency(row.cost)} />,
  },
  {
    key: "Created At",
    width: 165,
    sortValue: (row) => Date.parse(row.createdAt),
    render: (row) => <TimeCell value={row.createdAt} />,
  },
];

const COLUMN_KEYS = COLUMNS.map((c) => c.key);
/** Token counts are off by default, exactly as in the live table. */
const DEFAULT_COLUMNS = COLUMN_KEYS.filter((key) => key !== "Input" && key !== "Output");

const ACTIONS_COLUMN: LogColumn<ChatLogRow> = {
  key: "Actions",
  width: 90,
  align: "right",
  render: () => <RowActions />,
};

export function ChatLogsPanel() {
  const filters = useLogFilters({
    defaultPreset: "14d",
    defaultActiveFilters: DEFAULT_FILTERS,
    defaultColumns: DEFAULT_COLUMNS,
  });

  const [chatId, setChatId] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [previousChatId, setPreviousChatId] = useState("");

  const allRows = getChatLogs();

  const rows = useMemo(
    () =>
      allRows.filter(
        (row) =>
          inRange(row.createdAt, filters.range) &&
          ownedBy(row.owner, filters.owners) &&
          (matchesText(row.id, chatId) || matchesText(row.shortId, chatId)) &&
          matchesText(row.sessionId, sessionId) &&
          matchesText(row.previousChatId, previousChatId),
      ),
    [allRows, filters.range, filters.owners, chatId, sessionId, previousChatId],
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
      case "Chat ID":
        return <TextFilter label="Chat ID" value={chatId} onChange={setChatId} />;
      case "Session ID":
        return <TextFilter label="Session ID" value={sessionId} onChange={setSessionId} />;
      case "Previous Chat ID":
        return <TextFilter label="Previous Chat ID" value={previousChatId} onChange={setPreviousChatId} />;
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
        empty={{ title: "No chats found.", icon: false }}
      />
    </>
  );
}
