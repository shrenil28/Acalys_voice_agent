"use client";

/**
 * The Call Analysis grid: ended reasons, per-assistant duration, cost
 * breakdown, success evaluation, the failed-call list and concurrency.
 * Every panel reads from the same `useMetrics` controller.
 */

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { MetricsController } from "@/features/metrics/use-metrics";
import { COST_CATEGORY_LABEL } from "@/types/acalys-metrics";
import { formatCurrency, formatDuration } from "./metrics-aggregate";
import { AreaChart } from "./charts/AreaChart";
import { BarChart, type BarSeries } from "./charts/BarChart";
import { CHART_COLORS, colorAt } from "./charts/chart-theme";
import { FailureSummaryChip, UnsuccessfulCallsList } from "./UnsuccessfulCallsPanel";

/** Card shell shared by every panel in the grid. */
export function AnalysisPanel({
  title,
  action,
  children,
  className,
  bodyClassName,
}: {
  title: string;
  /** Optional control or summary chip aligned to the right of the title. */
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section
      className={cn(
        "flex flex-col overflow-hidden rounded-2xl border border-zinc-800/50 p-4 shadow-[rgba(0,0,0,0.2)_0px_10px_15px_-3px,rgba(0,0,0,0.2)_0px_4px_6px_-4px] backdrop-blur-sm md:p-6",
        className,
      )}
    >
      <div className="mb-4 flex items-center justify-between gap-3 md:mb-6">
        <p className="text-sm font-semibold leading-5 text-white/80 md:text-base md:leading-6">{title}</p>
        {action}
      </div>
      {/* No `flex-1` here: in a column flex box its `flex-basis: 0%` would win
          over the body's explicit height and collapse the chart to nothing. */}
      <div className={cn("relative min-h-0 w-full", bodyClassName)}>{children}</div>
    </section>
  );
}

const COST_SERIES: BarSeries[] = [
  { key: "llm", label: COST_CATEGORY_LABEL.llm, color: CHART_COLORS.emerald },
  { key: "stt", label: COST_CATEGORY_LABEL.stt, color: CHART_COLORS.violet },
  { key: "tts", label: COST_CATEGORY_LABEL.tts, color: CHART_COLORS.amber },
  { key: "platform", label: COST_CATEGORY_LABEL.platform, color: CHART_COLORS.blue },
];

const EVALUATION_SERIES: BarSeries[] = [
  { key: "Success", label: "Success", color: CHART_COLORS.emerald },
  { key: "Partial", label: "Partial", color: CHART_COLORS.amber },
  { key: "Failure", label: "Failure", color: CHART_COLORS.rose },
  { key: "Unknown", label: "Unknown", color: CHART_COLORS.blue },
];

export function CallAnalysis({ metrics }: { metrics: MetricsController }) {
  const { series } = metrics;

  const reasonSeries: BarSeries[] = series.reasons.map((reason, i) => ({
    key: reason,
    label: reason,
    color: colorAt(i),
  }));

  return (
    <div>
      <div className="flex items-center gap-3">
        <h2 className="text-xl font-bold leading-7 md:text-2xl md:leading-8">Call Analysis</h2>
        <div aria-hidden className="h-px flex-1 bg-[linear-gradient(to_right,rgba(49,49,53,0.5),rgba(0,0,0,0))]" />
      </div>

      <div className="mt-6 grid w-full grid-cols-1 gap-6">
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <AnalysisPanel title="Reason Call Ended" bodyClassName="h-[400px]">
            <BarChart
              data={series.endedReason}
              series={reasonSeries}
              stacked
              rotateTicks
              showTotal
              xLabel="Date"
              yLabel="Count"
              formatValue={(v) => v.toFixed(0)}
            />
          </AnalysisPanel>

          <AnalysisPanel title="Average Call Duration by Assistant" bodyClassName="h-[400px]">
            <BarChart
              data={series.durationByAssistant}
              series={[{ key: "duration", label: "Avg duration", color: CHART_COLORS.teal }]}
              rotateTicks
              showLegend={false}
              maxXTicks={12}
              xLabel="Assistant"
              yLabel="Seconds"
              formatValue={(v) => formatDuration(v)}
            />
          </AnalysisPanel>

          <AnalysisPanel title="Cost Breakdown" bodyClassName="h-[400px]" className="md:col-span-2">
            <BarChart
              data={series.cost}
              series={COST_SERIES}
              stacked
              rotateTicks
              showTotal
              xLabel="Date"
              yLabel="Cost"
              maxXTicks={16}
              formatValue={formatCurrency}
            />
          </AnalysisPanel>
        </div>

        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <AnalysisPanel title="Success Evaluation" bodyClassName="h-[400px]">
            <BarChart
              data={series.evaluation}
              series={EVALUATION_SERIES}
              stacked
              rotateTicks
              showTotal
              xLabel="Date"
              yLabel="Number of Calls"
              formatValue={(v) => v.toFixed(0)}
            />
          </AnalysisPanel>

          <AnalysisPanel
            title="Unsuccessful calls"
            action={<FailureSummaryChip failures={series.failureCount} total={metrics.callCount} />}
            bodyClassName="flex h-[400px] flex-col"
          >
            <UnsuccessfulCallsList calls={series.failures} />
          </AnalysisPanel>

          <AnalysisPanel title="Number of Concurrent Calls" bodyClassName="h-[220px]">
            <AreaChart
              data={series.concurrency}
              series={[{ key: "concurrent", label: "Peak concurrent", color: CHART_COLORS.sky }]}
              variant="full"
              xLabel="Date"
              maxXTicks={8}
              formatValue={(v) => v.toFixed(0)}
            />
          </AnalysisPanel>
        </div>
      </div>
    </div>
  );
}
