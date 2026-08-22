/**
 * Pure aggregation for the Metrics tab.
 *
 * Nothing here touches React or the DOM: filters + call records in, chart-ready
 * buckets out. Every date calculation is done in UTC through explicit `Date.UTC`
 * arithmetic so a server render and a browser render agree regardless of the
 * viewer's timezone.
 */

import {
  CALL_ENDED_REASONS,
  COST_CATEGORIES,
  SUCCESS_EVALUATIONS,
  callTotal,
  type CallEndedReason,
  type CallRecord,
  type CostCategory,
  type DateRange,
  type Granularity,
  type RangePreset,
  type RangePresetKey,
} from "@/types/acalys-metrics";
import { DATASET_END, DATASET_START } from "./metrics-data";

const HOUR = 3_600_000;
const DAY = 86_400_000;

/* ------------------------------------------------------------------ */
/* Ranges                                                              */

export const RANGE_PRESETS: RangePreset[] = [
  { key: "today", label: "Today", days: 0 },
  { key: "yesterday", label: "Yesterday", days: null },
  { key: "7d", label: "Last 7 days", days: 7 },
  { key: "14d", label: "Last 14 days", days: 14 },
  { key: "30d", label: "Last 30 days", days: 30 },
  { key: "90d", label: "Last 90 days", days: 90 },
  { key: "month", label: "This month", days: null },
  { key: "all", label: "All time", days: null },
];

/** Midnight UTC of the day `ms` falls in. */
function startOfDay(ms: number): number {
  return Math.floor(ms / DAY) * DAY;
}

/** Monday-start week containing `ms`. */
function startOfWeek(ms: number): number {
  const day = startOfDay(ms);
  const weekday = (new Date(day).getUTCDay() + 6) % 7; // 0 = Monday
  return day - weekday * DAY;
}

function startOfMonth(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

function addMonths(ms: number, count: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + count, 1);
}

/** The most recent day the dataset covers — the dashboard's "today". */
export const LATEST_DAY = DATASET_END - DAY;

/** Earliest / latest day the picker allows, as `YYYY-MM-DD`. */
export const DATASET_BOUNDS = {
  min: toDayInput(DATASET_START),
  max: toDayInput(DATASET_END - DAY),
};

/** `2026-08-17` — the value shape of an `<input type="date">`. */
export function toDayInput(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** A hand-picked window: two days plus a start and end time of day, in UTC. */
export type CustomRangeParts = {
  startDay: string;
  startTime: string;
  endDay: string;
  endTime: string;
};

/**
 * Turns picked days and times into a range. Both ends are inclusive — the end
 * minute itself counts — so the stored end is the minute after it. Out-of-order
 * picks are swapped rather than rejected.
 */
export function rangeFromParts(parts: CustomRangeParts): DateRange {
  const a = Date.parse(`${parts.startDay}T${parts.startTime}:00Z`);
  const b = Date.parse(`${parts.endDay}T${parts.endTime}:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return resolveRange("30d");
  return iso(Math.min(a, b), Math.max(a, b) + 60_000);
}

/** Splits an applied range back into picker parts, so presets light up the calendar. */
export function partsFromRange(range: DateRange): CustomRangeParts {
  const start = new Date(Date.parse(range.start));
  const lastInstant = new Date(Date.parse(range.end) - 60_000);
  return {
    startDay: toDayInput(start.getTime()),
    startTime: `${pad(start.getUTCHours())}:${pad(start.getUTCMinutes())}`,
    endDay: toDayInput(lastInstant.getTime()),
    endTime: `${pad(lastInstant.getUTCHours())}:${pad(lastInstant.getUTCMinutes())}`,
  };
}

export function resolveRange(preset: RangePresetKey): DateRange {
  const end = DATASET_END; // exclusive
  switch (preset) {
    case "today":
      return iso(LATEST_DAY, end);
    case "yesterday":
      return iso(LATEST_DAY - DAY, LATEST_DAY);
    case "7d":
      return iso(end - 7 * DAY, end);
    case "14d":
      return iso(end - 14 * DAY, end);
    case "30d":
      return iso(end - 30 * DAY, end);
    case "90d":
      return iso(end - 90 * DAY, end);
    case "month":
      return iso(startOfMonth(LATEST_DAY), end);
    case "all":
    default:
      return iso(DATASET_START, end);
  }
}

function iso(start: number, end: number): DateRange {
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

/**
 * Granularities that produce a readable number of buckets for the range.
 * Hours are pointless across three months, months across a single day — the
 * filter bar disables what doesn't apply instead of drawing a 2,000-bar chart.
 */
export function allowedGranularities(range: DateRange): Granularity[] {
  const span = Date.parse(range.end) - Date.parse(range.start);
  const out: Granularity[] = [];
  if (span <= 8 * DAY) out.push("hour");
  if (span <= 120 * DAY) out.push("day");
  if (span >= 10 * DAY) out.push("week");
  if (span >= 45 * DAY) out.push("month");
  return out.length > 0 ? out : ["day"];
}

/* ------------------------------------------------------------------ */
/* Buckets                                                             */

export type Bucket = {
  key: string;
  /** Axis tick, e.g. "Aug 17". */
  label: string;
  /** Axis tick in the ISO form the summary cards use, e.g. "2026-08-17". */
  isoLabel: string;
  /** Tooltip heading, e.g. "Aug 17, 2026". */
  fullLabel: string;
  start: number;
  end: number;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad(n: number): string {
  return n.toString().padStart(2, "0");
}

function labelFor(start: number, end: number, granularity: Granularity): Omit<Bucket, "key" | "start" | "end"> {
  const d = new Date(start);
  const month = MONTHS[d.getUTCMonth()];
  const dayLabel = `${month} ${d.getUTCDate()}`;
  const isoDay = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

  switch (granularity) {
    case "hour": {
      // Midnight carries the date, so a multi-day hourly axis stays unambiguous.
      const clock = d.getUTCHours() === 0 ? dayLabel : `${pad(d.getUTCHours())}:00`;
      return { label: clock, isoLabel: clock, fullLabel: `${dayLabel}, ${pad(d.getUTCHours())}:00` };
    }
    case "week": {
      const last = new Date(end - DAY);
      return {
        label: dayLabel,
        isoLabel: isoDay,
        fullLabel: `${dayLabel} – ${MONTHS[last.getUTCMonth()]} ${last.getUTCDate()}, ${last.getUTCFullYear()}`,
      };
    }
    case "month":
      return {
        label: `${month} ${d.getUTCFullYear()}`,
        isoLabel: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`,
        fullLabel: `${month} ${d.getUTCFullYear()}`,
      };
    case "day":
    default:
      return { label: dayLabel, isoLabel: isoDay, fullLabel: `${dayLabel}, ${d.getUTCFullYear()}` };
  }
}

/** Every bucket in the range, including the empty ones — gaps must show as gaps. */
export function buildBuckets(range: DateRange, granularity: Granularity): Bucket[] {
  const rangeStart = Date.parse(range.start);
  const rangeEnd = Date.parse(range.end);
  const buckets: Bucket[] = [];

  let cursor =
    granularity === "hour"
      ? Math.floor(rangeStart / HOUR) * HOUR
      : granularity === "week"
        ? startOfWeek(rangeStart)
        : granularity === "month"
          ? startOfMonth(rangeStart)
          : startOfDay(rangeStart);

  while (cursor < rangeEnd) {
    const next =
      granularity === "hour"
        ? cursor + HOUR
        : granularity === "week"
          ? cursor + 7 * DAY
          : granularity === "month"
            ? addMonths(cursor, 1)
            : cursor + DAY;

    buckets.push({ key: String(cursor), start: cursor, end: next, ...labelFor(cursor, next, granularity) });
    cursor = next;
  }

  return buckets;
}

/** Index of the bucket a timestamp belongs to, or -1. Binary search — the
 *  hourly "all time" view has thousands of buckets. */
function bucketIndex(buckets: Bucket[], ms: number): number {
  let lo = 0;
  let hi = buckets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ms < buckets[mid].start) hi = mid - 1;
    else if (ms >= buckets[mid].end) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/* ------------------------------------------------------------------ */
/* Filtering + summaries                                               */

export function filterCalls(
  calls: CallRecord[],
  range: DateRange,
  assistantId: string,
): CallRecord[] {
  const start = Date.parse(range.start);
  const end = Date.parse(range.end);
  return calls.filter((call) => {
    const at = Date.parse(call.startedAt);
    if (at < start || at >= end) return false;
    return assistantId === "all" || call.assistantId === assistantId;
  });
}

export type MetricsSummary = {
  totalMinutes: number;
  callCount: number;
  totalSpent: number;
  avgCostPerCall: number;
};

export function summarize(calls: CallRecord[]): MetricsSummary {
  const totalSeconds = calls.reduce((sum, c) => sum + c.durationSec, 0);
  const totalSpent = calls.reduce((sum, c) => sum + callTotal(c.cost), 0);
  return {
    totalMinutes: totalSeconds / 60,
    callCount: calls.length,
    totalSpent,
    avgCostPerCall: calls.length === 0 ? 0 : totalSpent / calls.length,
  };
}

/* ------------------------------------------------------------------ */
/* Series                                                              */

/** One x-position of a chart: a bucket plus one number per series key. */
export type ChartDatum = {
  key: string;
  label: string;
  isoLabel: string;
  fullLabel: string;
  values: Record<string, number>;
};

/** Single-series time series, e.g. minutes per day. */
export function timeSeries(
  calls: CallRecord[],
  buckets: Bucket[],
  seriesKey: string,
  reduce: (calls: CallRecord[]) => number,
): ChartDatum[] {
  const grouped: CallRecord[][] = buckets.map(() => []);
  for (const call of calls) {
    const i = bucketIndex(buckets, Date.parse(call.startedAt));
    if (i >= 0) grouped[i].push(call);
  }
  return buckets.map((bucket, i) => ({
    key: bucket.key,
    label: bucket.label,
    isoLabel: bucket.isoLabel,
    fullLabel: bucket.fullLabel,
    values: { [seriesKey]: reduce(grouped[i]) },
  }));
}

/** Multi-series time series split by a categorical field. */
export function categorySeries<C extends string>(
  calls: CallRecord[],
  buckets: Bucket[],
  categories: readonly C[],
  categoryOf: (call: CallRecord) => C,
  weight: (call: CallRecord) => number = () => 1,
): ChartDatum[] {
  const data: ChartDatum[] = buckets.map((bucket) => ({
    key: bucket.key,
    label: bucket.label,
    isoLabel: bucket.isoLabel,
    fullLabel: bucket.fullLabel,
    values: Object.fromEntries(categories.map((c) => [c, 0])) as Record<string, number>,
  }));

  for (const call of calls) {
    const i = bucketIndex(buckets, Date.parse(call.startedAt));
    if (i < 0) continue;
    const category = categoryOf(call);
    data[i].values[category] = (data[i].values[category] ?? 0) + weight(call);
  }

  return data;
}

/** Ended reasons that actually occur in the filtered window, busiest first. */
export function activeEndedReasons(calls: CallRecord[]): CallEndedReason[] {
  const counts = new Map<CallEndedReason, number>();
  for (const call of calls) counts.set(call.endedReason, (counts.get(call.endedReason) ?? 0) + 1);
  return CALL_ENDED_REASONS.filter((r) => (counts.get(r) ?? 0) > 0).sort(
    (a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0),
  );
}

export function endedReasonSeries(calls: CallRecord[], buckets: Bucket[]): ChartDatum[] {
  return categorySeries(calls, buckets, activeEndedReasons(calls), (c) => c.endedReason);
}

export function successEvaluationSeries(calls: CallRecord[], buckets: Bucket[]): ChartDatum[] {
  return categorySeries(calls, buckets, SUCCESS_EVALUATIONS, (c) => c.evaluation);
}

export function costBreakdownSeries(calls: CallRecord[], buckets: Bucket[]): ChartDatum[] {
  const data: ChartDatum[] = buckets.map((bucket) => ({
    key: bucket.key,
    label: bucket.label,
    isoLabel: bucket.isoLabel,
    fullLabel: bucket.fullLabel,
    values: Object.fromEntries(COST_CATEGORIES.map((c) => [c, 0])) as Record<string, number>,
  }));

  for (const call of calls) {
    const i = bucketIndex(buckets, Date.parse(call.startedAt));
    if (i < 0) continue;
    for (const category of COST_CATEGORIES) {
      data[i].values[category] += call.cost[category as CostCategory];
    }
  }

  return data;
}

/** Mean call duration per assistant, in seconds, longest first. */
export function avgDurationByAssistant(calls: CallRecord[]): ChartDatum[] {
  const totals = new Map<string, { name: string; seconds: number; count: number }>();
  for (const call of calls) {
    const entry = totals.get(call.assistantId) ?? { name: call.assistantName, seconds: 0, count: 0 };
    entry.seconds += call.durationSec;
    entry.count += 1;
    totals.set(call.assistantId, entry);
  }

  return [...totals.entries()]
    .map(([id, entry]) => ({
      key: id,
      label: entry.name.split("—")[0].trim(),
      isoLabel: entry.name,
      fullLabel: `${entry.name} · ${entry.count} calls`,
      values: { duration: entry.seconds / entry.count },
    }))
    .sort((a, b) => b.values.duration - a.values.duration);
}

/**
 * Peak simultaneous calls per bucket. Calls are swept as +1/-1 events so a
 * call spanning two buckets counts toward both.
 */
export function concurrentCallSeries(calls: CallRecord[], buckets: Bucket[]): ChartDatum[] {
  const events: { at: number; delta: number }[] = [];
  for (const call of calls) {
    const start = Date.parse(call.startedAt);
    events.push({ at: start, delta: 1 }, { at: start + call.durationSec * 1000, delta: -1 });
  }
  events.sort((a, b) => a.at - b.at || a.delta - b.delta);

  const peaks = new Array(buckets.length).fill(0) as number[];
  let live = 0;
  let cursor = 0;

  for (const event of events) {
    // Buckets the sweep passes over sit at the current level for their whole width.
    while (cursor < buckets.length && buckets[cursor].end <= event.at) {
      peaks[cursor] = Math.max(peaks[cursor], live);
      cursor += 1;
    }
    if (cursor >= buckets.length) break;
    if (event.at >= buckets[cursor].start) peaks[cursor] = Math.max(peaks[cursor], live);
    live += event.delta;
    if (event.at >= buckets[cursor].start) peaks[cursor] = Math.max(peaks[cursor], live);
  }

  // Whatever is still running spills into the remaining buckets.
  while (cursor < buckets.length) {
    peaks[cursor] = Math.max(peaks[cursor], live);
    cursor += 1;
  }

  return buckets.map((bucket, i) => ({
    key: bucket.key,
    label: bucket.label,
    isoLabel: bucket.isoLabel,
    fullLabel: bucket.fullLabel,
    values: { concurrent: peaks[i] },
  }));
}

export type UnsuccessfulCall = {
  id: string;
  assistantName: string;
  startedAt: string;
  durationSec: number;
  endedReason: CallEndedReason;
  cost: number;
  customer: string;
};

/** Failed calls, most recent first. */
export function unsuccessfulCalls(calls: CallRecord[], limit = 8): UnsuccessfulCall[] {
  return calls
    .filter((c) => c.evaluation === "Failure")
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, limit)
    .map((c) => ({
      id: c.id,
      assistantName: c.assistantName,
      startedAt: c.startedAt,
      durationSec: c.durationSec,
      endedReason: c.endedReason,
      cost: callTotal(c.cost),
      customer: c.customer,
    }));
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */

export function formatRangeLabel(range: DateRange): string {
  const start = new Date(Date.parse(range.start));
  const end = new Date(Date.parse(range.end) - 1); // last instant inside the range
  const fmt = (d: Date) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
  return fmt(start) === fmt(end) ? fmt(start) : `${fmt(start)} - ${fmt(end)}`;
}

/** `call.in-progress.error-assistant-…` → `Error assistant …`, for list rows. */
export function humanizeReason(reason: string): string {
  const tail = reason.split(".").pop() ?? reason;
  const words = tail.replace(/-/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function formatMinutes(minutes: number): string {
  return minutes.toFixed(2);
}

export function formatCurrency(amount: number): string {
  if (amount === 0) return "$0.00";
  return amount < 0.01 ? `$${amount.toFixed(4)}` : `$${amount.toFixed(2)}`;
}

export function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return mins > 0 ? `${mins}m ${pad(secs)}s` : `${secs}s`;
}

export function formatDateTime(isoString: string): string {
  const d = new Date(Date.parse(isoString));
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
