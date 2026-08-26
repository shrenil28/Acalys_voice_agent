/**
 * Turns an insight definition into a plottable series.
 *
 * The rows are the same call records the Logs page renders -- the aggregation is
 * real, and an insight over a period with no calls returns nothing rather than a
 * shape. A chart that invents its own bars is worse than an empty panel: the
 * empty panel is merely unhelpful, while the invented one is wrong in a way
 * nobody can see.
 *
 * Latency columns have no field on a call record yet, so an insight over one
 * yields no series and the widget says so. That is the honest answer until the
 * runtime records them.
 */

import { getCallLogs } from "../logs/logs-data";
import type { CallLogRow } from "@/types/acalys-logs";
import type { Board, Insight, InsightFilter, InsightQuery } from "@/types/acalys-board";

export type SeriesPoint = { label: string; values: number[] };

export type InsightSeries = {
  /** One name per plotted series, in the same order as every point's `values`. */
  seriesNames: string[];
  points: SeriesPoint[];
  /** Set when the insight cannot be plotted at all, rather than merely having no rows. */
  unsupportedReason?: string;
};

const RANGE_MS: Record<string, number> = {
  "1h": 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "3d": 3 * 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "14d": 14 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

/** Columns a call record can actually answer for. */
const NUMERIC_COLUMN: Record<string, (row: CallLogRow) => number | null> = {
  cost: (row) => row.cost,
  duration: (row) => row.durationSec,
};

function callTypeId(row: CallLogRow): string {
  return row.type.toLowerCase().replace(/\s+call$/, "").replace(/\s+/g, "-");
}

function fieldValue(row: CallLogRow, field: string): string | null {
  switch (field) {
    case "assistant":
      return row.owner.kind === "assistant" ? row.owner.id : null;
    case "squad":
      return row.owner.kind === "squad" ? row.owner.id : null;
    case "call-type":
      return callTypeId(row);
    case "status":
      return row.status ?? (row.endedReason ? "ended" : null);
    case "ended-reason":
      return row.endedReason;
    case "phone-number":
      return row.assistantPhone;
    case "customer-number":
      return row.customerPhone;
    default:
      // Workflows and campaigns are not represented on a call record yet.
      return null;
  }
}

function matchesFilter(row: CallLogRow, filter: InsightFilter): boolean {
  // A filter with no value yet is still being written; treating it as
  // "matches nothing" would blank the chart while the user is mid-edit.
  if (!filter.value) return true;
  const actual = fieldValue(row, filter.field);
  const expected = filter.value.toLowerCase();
  const value = (actual ?? "").toLowerCase();
  switch (filter.operator) {
    case "equals":
      return value === expected;
    case "not-equals":
      return value !== expected;
    case "contains":
      return value.includes(expected);
    case "does-not-contain":
      return !value.includes(expected);
    default:
      return true;
  }
}

function bucketKey(date: Date, bucket: string): string {
  if (bucket === "weekly") {
    // Week starting Monday, so a week label is stable regardless of when it is read.
    const monday = new Date(date);
    const offset = (monday.getUTCDay() + 6) % 7;
    monday.setUTCDate(monday.getUTCDate() - offset);
    return monday.toISOString().slice(0, 10);
  }
  return date.toISOString().slice(0, 10);
}

function bucketLabel(key: string): string {
  return key.slice(5);
}

/** Every bucket in the window, so a gap renders as a gap rather than closing up. */
function bucketKeys(from: Date, to: Date, bucket: string): string[] {
  const keys: string[] = [];
  const cursor = new Date(bucketKey(from, bucket));
  const end = new Date(bucketKey(to, bucket));
  const stepDays = bucket === "weekly" ? 7 : 1;
  while (cursor <= end) {
    keys.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + stepDays);
  }
  return keys;
}

function aggregate(rows: CallLogRow[], query: InsightQuery): number | null {
  if (query.operation === "count") return rows.length;
  if (query.operation === "count-distinct") {
    return new Set(rows.map((row) => fieldValue(row, query.column) ?? row.id)).size;
  }

  const read = NUMERIC_COLUMN[query.column];
  // No numeric field means no honest number to report -- not zero.
  if (!read) return null;
  const values = rows.map(read).filter((value): value is number => value !== null);
  if (values.length === 0) return 0;

  switch (query.operation) {
    case "sum":
      return values.reduce((sum, value) => sum + value, 0);
    case "average":
      return values.reduce((sum, value) => sum + value, 0) / values.length;
    case "min":
      return Math.min(...values);
    case "max":
      return Math.max(...values);
    default:
      return null;
  }
}

export function computeInsightSeries(insight: Insight, board: Board): InsightSeries {
  const callQueries = insight.queries.filter((query) => query.table === "call");
  if (callQueries.length === 0) {
    return {
      seriesNames: [],
      points: [],
      unsupportedReason: "Structured Output insights need a data source that is not connected yet.",
    };
  }

  const unsupported = callQueries.find(
    (query) =>
      query.operation !== "count" &&
      query.operation !== "count-distinct" &&
      !NUMERIC_COLUMN[query.column],
  );
  if (unsupported) {
    return {
      seriesNames: [],
      points: [],
      unsupportedReason: `Calls do not record ${unsupported.column.replace(/-/g, " ")} yet.`,
    };
  }

  const now = new Date();
  const windowMs = RANGE_MS[board.range] ?? RANGE_MS["30d"];
  const from = new Date(now.getTime() - windowMs);

  const rows = getCallLogs().filter((row) => {
    const started = row.startedAt ?? row.createdAt;
    if (!started) return false;
    const at = new Date(started);
    if (Number.isNaN(at.getTime()) || at < from || at > now) return false;
    if (board.assistant !== "all" && fieldValue(row, "assistant") !== board.assistant) return false;
    return true;
  });

  const keys = bucketKeys(from, now, board.bucket);
  const byBucket = new Map<string, CallLogRow[]>();
  for (const row of rows) {
    const key = bucketKey(new Date(row.startedAt ?? row.createdAt!), board.bucket);
    byBucket.set(key, [...(byBucket.get(key) ?? []), row]);
  }

  // Grouping splits each bucket by a dimension; without it each query is its own
  // series, which is what the formula-free single-query case renders.
  const groupField = insight.groupBy[0];
  const groupValues = groupField
    ? [...new Set(rows.map((row) => fieldValue(row, groupField) ?? "unknown"))].sort()
    : null;

  const seriesNames = groupValues
    ? groupValues
    : callQueries.map((query) => query.name);

  const points: SeriesPoint[] = keys.map((key) => {
    const bucketRows = byBucket.get(key) ?? [];
    const values = groupValues
      ? groupValues.map((group) => {
          const query = callQueries[0];
          const scoped = bucketRows.filter(
            (row) =>
              (fieldValue(row, groupField!) ?? "unknown") === group &&
              query.filters.every((filter) => matchesFilter(row, filter)),
          );
          return aggregate(scoped, query) ?? 0;
        })
      : callQueries.map((query) => {
          const scoped = bucketRows.filter((row) =>
            query.filters.every((filter) => matchesFilter(row, filter)),
          );
          return aggregate(scoped, query) ?? 0;
        });
    return { label: bucketLabel(key), values };
  });

  return { seriesNames, points };
}

/** True when there is nothing to plot, as opposed to something plotted as zero. */
export function isEmptySeries(series: InsightSeries): boolean {
  return series.points.every((point) => point.values.every((value) => value === 0));
}

/** Axis ticks that land on round numbers, as the live charts do. */
export function axisTicks(max: number): number[] {
  if (max <= 0) return [0, 0.25, 0.5, 0.75, 1];
  const step = max / 4;
  return [0, step, step * 2, step * 3, max];
}

export function formatTick(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(2).replace(/\.?0+$/, "");
}
