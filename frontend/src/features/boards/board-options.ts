/**
 * Menu vocabulary used by the insight builder. Static values live beside the
 * feature until analytics metadata becomes server-owned.
 */

import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import type { FilterOption } from "@/components/dashboard/FilterSelect";

export const BOARD_TABLES: FilterOption[] = [
  { id: "call", label: "Call" },
  { id: "structured-output", label: "Structured Output" },
];

export const CALL_COLUMNS: FilterOption[] = [
  { id: "id", label: "ID" },
  { id: "cost", label: "Cost" },
  { id: "duration", label: "Duration" },
  { id: "model-latency", label: "Model Latency" },
  { id: "voice-latency", label: "Voice Latency" },
  { id: "transcriber-latency", label: "Transcriber Latency" },
  { id: "turn-latency", label: "Turn Latency" },
  { id: "endpointing-latency", label: "Endpointing Latency" },
];

/** Temporary table-column catalogue until analytics metadata is server-backed. */
export const STRUCTURED_OUTPUT_COLUMNS: FilterOption[] = [
  { id: "id", label: "ID" },
  { id: "name", label: "Name" },
  { id: "value", label: "Value" },
  { id: "created-at", label: "Created At" },
];

export function columnsFor(table: string): FilterOption[] {
  return table === "structured-output" ? STRUCTURED_OUTPUT_COLUMNS : CALL_COLUMNS;
}

/** Extrapolated — only "Count" was visible in the capture. */
export const OPERATIONS: FilterOption[] = [
  { id: "count", label: "Count" },
  { id: "count-distinct", label: "Count Distinct" },
  { id: "sum", label: "Sum" },
  { id: "average", label: "Average" },
  { id: "min", label: "Min" },
  { id: "max", label: "Max" },
];

/** Keep call-table columns limited to fields the current UI can render truthfully. */
export const FILTER_FIELDS: FilterOption[] = [
  { id: "assistant", label: "Assistant" },
  { id: "workflow", label: "Workflow" },
  { id: "squad", label: "Squad" },
  { id: "phone-number", label: "Phone Number" },
  { id: "campaign", label: "Campaign" },
  { id: "call-type", label: "Call Type" },
  { id: "status", label: "Status" },
  { id: "ended-reason", label: "Ended Reason" },
  { id: "started-at", label: "Started At" },
  { id: "ended-at", label: "Ended At" },
];

export const FILTER_FIELDS_HEADING = "Call Information";

export const FILTER_OPERATORS: FilterOption[] = [
  { id: "equals", label: "= equals" },
  { id: "not-equals", label: "!= not equals" },
  { id: "contains", label: "contains" },
  { id: "does-not-contain", label: "does not contain" },
];

export const GROUP_BY_OPTIONS: FilterOption[] = [
  { id: "call-type", label: "Call Type" },
  { id: "ended-reason", label: "Ended Reason" },
  { id: "assistant", label: "Assistant" },
  { id: "workflow", label: "Workflow" },
  { id: "squad", label: "Squad" },
  { id: "phone-number", label: "Phone Number" },
  { id: "customer-number", label: "Customer Number" },
  { id: "campaign", label: "Campaign" },
];

export const RANGE_OPTIONS: FilterOption[] = [
  { id: "1h", label: "Last Hour" },
  { id: "24h", label: "Last 24 Hours" },
  { id: "3d", label: "Last 3 Days" },
  { id: "7d", label: "Last 7 Days" },
  { id: "14d", label: "Last 14 Days" },
  { id: "30d", label: "Last 30 Days" },
  { id: "custom", label: "Custom Range" },
];

export const BUCKET_OPTIONS: FilterOption[] = [
  { id: "days", label: "Days" },
  { id: "weekly", label: "Weekly" },
];

export const REFRESH_OPTIONS: FilterOption[] = [
  { id: "off", label: "Off" },
  { id: "30s", label: "30s" },
  { id: "1m", label: "1m" },
  { id: "5m", label: "5m" },
];

export const CHART_TYPES: FilterOption[] = [
  { id: "pie", label: "Pie" },
  { id: "line", label: "Line" },
  { id: "bar", label: "Bar" },
  { id: "text", label: "Text" },
];

/** The board toolbar's assistant filter. */
export const ASSISTANT_OPTIONS: FilterOption[] = [
  { id: "all", label: "All Assistants" },
  ...METRICS_ASSISTANTS.map((a) => ({ id: a.id, label: a.name })),
];

/** Values offered for a filter, once its field is chosen. */
export function filterValueOptions(field: string): FilterOption[] {
  switch (field) {
    case "assistant":
      return METRICS_ASSISTANTS.map((a) => ({ id: a.id, label: a.name }));
    case "call-type":
      return [
        { id: "inbound", label: "Inbound" },
        { id: "outbound", label: "Outbound" },
        { id: "web", label: "Web" },
      ];
    case "status":
      return [
        { id: "ended", label: "Ended" },
        { id: "in-progress", label: "In Progress" },
        { id: "queued", label: "Queued" },
      ];
    default:
      return [];
  }
}

/** Placeholder for a filter's value control, e.g. "Select Assistant". */
export function filterValuePlaceholder(field: string): string {
  const label = FILTER_FIELDS.find((f) => f.id === field)?.label ?? "Value";
  return `Select ${label}`;
}

export function labelOf(options: FilterOption[], id: string, fallback = ""): string {
  return options.find((o) => o.id === id)?.label ?? fallback;
}
