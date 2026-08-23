"use client";

/**
 * State + derived data for the Metrics tab.
 *
 * The three filters (date range, grouping, assistant) are the only inputs;
 * every panel on the page is a `useMemo` off them, so adding a chart means
 * adding one selector here rather than a new fetch.
 */

import { useMemo, useState } from "react";
import {
  METRICS_ASSISTANTS,
  getCallRecords,
} from "@/features/metrics/metrics-data";
import {
  allowedGranularities,
  avgDurationByAssistant,
  buildBuckets,
  concurrentCallSeries,
  costBreakdownSeries,
  endedReasonSeries,
  filterCalls,
  formatRangeLabel,
  partsFromRange,
  rangeFromParts,
  resolveRange,
  type CustomRangeParts,
  successEvaluationSeries,
  summarize,
  timeSeries,
  unsuccessfulCalls,
  activeEndedReasons,
} from "@/features/metrics/metrics-aggregate";
import { callTotal, type Granularity, type RangePresetKey } from "@/types/acalys-metrics";

export function useMetrics() {
  const [preset, setPreset] = useState<RangePresetKey>("30d");
  const [granularity, setGranularity] = useState<Granularity>("day");
  const [assistantId, setAssistantId] = useState("all");
  /** The days and times behind the `custom` preset. */
  const [customParts, setCustomParts] = useState<CustomRangeParts>(() => partsFromRange(resolveRange("30d")));

  const range = useMemo(
    () => (preset === "custom" ? rangeFromParts(customParts) : resolveRange(preset)),
    [preset, customParts],
  );
  const granularities = useMemo(() => allowedGranularities(range), [range]);

  /* A range change can invalidate the chosen grouping (hours across 90 days).
   * Resolving it here keeps the correction render-pure — no effect, no flash of
   * a 2,000-bucket chart. */
  const activeGranularity = granularities.includes(granularity)
    ? granularity
    : (granularities.find((g) => g === "day") ?? granularities[0]);

  const calls = useMemo(() => filterCalls(getCallRecords(), range, assistantId), [range, assistantId]);
  const buckets = useMemo(() => buildBuckets(range, activeGranularity), [range, activeGranularity]);

  const summary = useMemo(() => summarize(calls), [calls]);

  const series = useMemo(
    () => ({
      minutes: timeSeries(calls, buckets, "minutes", (bucket) =>
        bucket.reduce((sum, c) => sum + c.durationSec, 0) / 60,
      ),
      calls: timeSeries(calls, buckets, "calls", (bucket) => bucket.length),
      spend: timeSeries(calls, buckets, "spend", (bucket) =>
        bucket.reduce((sum, c) => sum + callTotal(c.cost), 0),
      ),
      avgCost: timeSeries(calls, buckets, "avgCost", (bucket) =>
        bucket.length === 0 ? 0 : bucket.reduce((sum, c) => sum + callTotal(c.cost), 0) / bucket.length,
      ),
      endedReason: endedReasonSeries(calls, buckets),
      cost: costBreakdownSeries(calls, buckets),
      evaluation: successEvaluationSeries(calls, buckets),
      concurrency: concurrentCallSeries(calls, buckets),
      durationByAssistant: avgDurationByAssistant(calls),
      failures: unsuccessfulCalls(calls, 25),
      failureCount: calls.filter((c) => c.evaluation === "Failure").length,
      reasons: activeEndedReasons(calls),
    }),
    [calls, buckets],
  );

  return {
    // filters
    preset,
    setPreset,
    range,
    rangeLabel: formatRangeLabel(range),
    customParts,
    /** Switches to the custom preset and applies the picked window in one step. */
    applyCustomRange: (parts: CustomRangeParts) => {
      setCustomParts(parts);
      setPreset("custom");
    },
    granularity: activeGranularity,
    setGranularity,
    granularities,
    assistantId,
    setAssistantId,
    assistants: METRICS_ASSISTANTS,
    // data
    summary,
    series,
    callCount: calls.length,
  };
}

export type MetricsController = ReturnType<typeof useMetrics>;
