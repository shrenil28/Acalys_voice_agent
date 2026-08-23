"use client";

/**
 * The four headline tiles. Each is the same card with a different series, so
 * adding a fifth metric is one entry in `CARDS` — the layout follows.
 */

import type { MetricsController } from "@/features/metrics/use-metrics";
import { formatCurrency, formatMinutes, type ChartDatum } from "./metrics-aggregate";
import { MetricCard } from "./MetricCard";
import { AreaChart } from "./charts/AreaChart";
import { CHART_COLORS, type ChartColorName } from "./charts/chart-theme";

type SummaryCard = {
  key: string;
  title: string;
  color: ChartColorName;
  /** The headline figure. */
  value: (summary: MetricsController["summary"]) => string;
  series: (series: MetricsController["series"]) => ChartDatum[];
  seriesKey: string;
  seriesLabel: string;
  formatPoint: (value: number) => string;
};

const CARDS: SummaryCard[] = [
  {
    key: "minutes",
    title: "Total Call Minutes",
    color: "emerald",
    value: (s) => formatMinutes(s.totalMinutes),
    series: (s) => s.minutes,
    seriesKey: "minutes",
    seriesLabel: "Minutes",
    formatPoint: (v) => `${v.toFixed(2)} min`,
  },
  {
    key: "calls",
    title: "Number of Calls",
    color: "amber",
    value: (s) => s.callCount.toLocaleString("en-US"),
    series: (s) => s.calls,
    seriesKey: "calls",
    seriesLabel: "Calls",
    formatPoint: (v) => v.toFixed(0),
  },
  {
    key: "spend",
    title: "Total Spent",
    color: "violet",
    value: (s) => formatCurrency(s.totalSpent),
    series: (s) => s.spend,
    seriesKey: "spend",
    seriesLabel: "Spend",
    formatPoint: formatCurrency,
  },
  {
    key: "avgCost",
    title: "Average Cost per Call",
    color: "blue",
    value: (s) => formatCurrency(s.avgCostPerCall),
    series: (s) => s.avgCost,
    seriesKey: "avgCost",
    seriesLabel: "Avg cost",
    formatPoint: formatCurrency,
  },
];

export function MetricsSummaryGrid({ metrics }: { metrics: MetricsController }) {
  return (
    <div className="mt-4 grid w-full grid-cols-1 gap-4 sm:grid-cols-2 2xl:grid-cols-4">
      {CARDS.map((card) => (
        <MetricCard
          key={card.key}
          title={card.title}
          value={card.value(metrics.summary)}
          color={card.color}
        >
          <AreaChart
            data={card.series(metrics.series)}
            series={[
              { key: card.seriesKey, label: card.seriesLabel, color: CHART_COLORS[card.color] },
            ]}
            variant="compact"
            tickFormat="iso"
            xLabel="Date"
            formatValue={card.formatPoint}
          />
        </MetricCard>
      ))}
    </div>
  );
}
