"use client";

/**
 * The Metrics tab: a 52px top bar with the page title and the three filters,
 * above a scrolling dashboard of summary cards and the Call Analysis grid.
 */

import { useMetrics } from "@/features/metrics/use-metrics";
import { MetricsFilterBar } from "./MetricsFilterBar";
import { MetricsSummaryGrid } from "./MetricsSummaryGrid";
import { CallAnalysis } from "./CallAnalysis";

export function MetricsView() {
  const metrics = useMetrics();

  return (
    <div className="relative flex h-full w-full overflow-hidden bg-background font-sans text-foreground">
      <div className="h-full w-full overflow-auto">
        <div className="sticky top-0 z-30 flex h-[52px] items-center border-b border-border bg-background/95 backdrop-blur-sm">
          <div className="flex-1 overflow-hidden">
            <div className="overflow-auto px-4">
              <h1 className="w-max font-semibold">Metrics</h1>
            </div>
          </div>
          <MetricsFilterBar metrics={metrics} />
        </div>

        <div className="flex w-full flex-col gap-6 px-4 pb-8 md:gap-8 md:px-6">
          <MetricsSummaryGrid metrics={metrics} />
          <CallAnalysis metrics={metrics} />
        </div>
      </div>
    </div>
  );
}
