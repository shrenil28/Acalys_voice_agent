"use client";

/**
 * Bar chart with stacked and grouped modes — Reason Call Ended, Cost Breakdown,
 * Success Evaluation and Average Call Duration by Assistant all render through
 * here. Clicking a legend entry mutes that series and rescales the axis, which
 * is what makes a stack of eight ended reasons readable.
 */

import { useId, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import type { ChartDatum } from "../metrics-aggregate";
import { ChartAxes, plotRect, type AxisTick } from "./ChartAxes";
import { ChartEmpty, ChartLegend, ChartTooltip, useHoverIndex, type LegendItem } from "./chart-parts";
import { axisFormatter, bandScale, barPath, linearScale, tickStride } from "./chart-scales";
import { BAR, MARGIN, type ChartColor, type ChartMargin } from "./chart-theme";
import { useElementSize } from "@/hooks/use-element-size";

export type BarSeries = { key: string; label: string; color: ChartColor };

type BarChartProps = {
  data: ChartDatum[];
  series: BarSeries[];
  /** Stack series on top of each other instead of side by side. */
  stacked?: boolean;
  variant?: "compact" | "full";
  margin?: ChartMargin;
  xLabel?: string;
  yLabel?: string;
  tickFormat?: "short" | "iso";
  rotateTicks?: boolean;
  maxXTicks?: number;
  formatValue?: (value: number) => string;
  showLegend?: boolean;
  /** Adds a Total row to the tooltip — useful for stacks. */
  showTotal?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
  className?: string;
};

export function BarChart({
  data,
  series,
  stacked = false,
  variant = "full",
  margin,
  xLabel,
  yLabel,
  tickFormat = "short",
  rotateTicks = false,
  maxXTicks,
  formatValue,
  showLegend = true,
  showTotal = false,
  emptyTitle,
  emptyDescription,
  className,
}: BarChartProps) {
  const gradientId = useId();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const { ref, size } = useElementSize<HTMLDivElement>();
  const { hover, track, clear } = useHoverIndex(svgRef);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const { ref: legendRef, size: legendSize } = useElementSize<HTMLDivElement>();

  const visible = useMemo(() => series.filter((s) => !hidden.has(s.key)), [series, hidden]);
  const hasData = data.some((d) => series.some((s) => (d.values[s.key] ?? 0) > 0));

  const base = margin ?? MARGIN[variant];
  // The legend floats over the plot, so the plot starts below whatever it took.
  const box = { ...base, top: base.top + (showLegend ? legendSize.height + 6 : 0) };
  const plot = plotRect(size.width, size.height, box);
  const ready = size.width > box.left + box.right + 10 && size.height > box.top + box.bottom + 10;

  const rawMax = Math.max(
    ...data.map((datum) =>
      stacked
        ? visible.reduce((sum, s) => sum + (datum.values[s.key] ?? 0), 0)
        : Math.max(...visible.map((s) => datum.values[s.key] ?? 0), 0),
    ),
    0,
  );

  const scale = linearScale(rawMax, plot.top, plot.bottom);
  const formatAxis = axisFormatter(scale.ticks);
  const formatPoint = formatValue ?? formatAxis;
  const band = bandScale(data.length, plot.left, plot.right, BAR.gap, BAR.maxWidth);
  const groupWidth = stacked ? band.width : band.width / Math.max(1, visible.length);

  /* Rotated labels stack diagonally and need ~24px of x each; upright ISO dates
   * need ~64px. Deriving the stride from the measured width keeps every panel
   * legible from a phone to an ultrawide. */
  const labelPitch = rotateTicks ? 24 : tickFormat === "iso" ? 64 : 46;
  const fitTicks = Math.max(2, Math.floor(plot.width / labelPitch));
  const stride = tickStride(data.length, Math.min(maxXTicks ?? Number.POSITIVE_INFINITY, fitTicks));
  const xTicks: AxisTick[] = data
    .map((datum, i) => ({ position: band.center(i), label: tickFormat === "iso" ? datum.isoLabel : datum.label, i }))
    .filter((tick) => tick.i % stride === 0);
  const yTicks: AxisTick[] = scale.ticks.map((value) => ({ position: scale.y(value), label: formatAxis(value) }));

  const legend: LegendItem[] = series.map((s) => ({ key: s.key, label: s.label, color: s.color }));

  const indexAt = (localX: number) => {
    if (data.length === 0 || localX < plot.left || localX > plot.right) return -1;
    return Math.min(data.length - 1, Math.max(0, Math.floor((localX - plot.left) / band.bandWidth)));
  };

  const toggle = (key: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      // Never let the last visible series be hidden — an empty plot reads as a bug.
      if (next.has(key)) next.delete(key);
      else if (series.length - next.size > 1) next.add(key);
      return next;
    });

  if (!hasData) {
    return (
      <div className={cn("h-full w-full", className)}>
        <ChartEmpty title={emptyTitle} description={emptyDescription} />
      </div>
    );
  }

  return (
    <div ref={ref} className={cn("relative h-full w-full", className)}>
      {showLegend ? (
        <div ref={legendRef} className="absolute right-2 top-0 z-[1] max-w-[78%] pl-3">
          <ChartLegend items={legend} onToggle={toggle} hidden={hidden} />
        </div>
      ) : null}

      {ready ? (
        <svg
          ref={svgRef}
          width={size.width}
          height={size.height}
          className="block overflow-visible"
          role="img"
          aria-label={series.map((s) => s.label).join(", ")}
        >
          <defs>
            {series.map((s) => (
              <linearGradient key={s.key} id={`${gradientId}-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={s.color.from} stopOpacity={BAR.fromOpacity} />
                <stop offset="100%" stopColor={s.color.to} stopOpacity={BAR.toOpacity} />
              </linearGradient>
            ))}
          </defs>

          <ChartAxes
            plot={plot}
            xTicks={xTicks}
            yTicks={yTicks}
            xLabel={xLabel}
            yLabel={yLabel}
            rotateXTicks={rotateTicks}
          />

          {hover ? (
            <rect
              x={band.start(hover.index)}
              y={plot.top}
              width={band.bandWidth}
              height={plot.height}
              fill="#ffffff"
              fillOpacity={0.04}
              pointerEvents="none"
            />
          ) : null}

          {data.map((datum, i) => {
            const groupLeft = band.center(i) - band.width / 2;
            let stackBottom = plot.bottom;

            return (
              <g key={datum.key}>
                {visible.map((s, seriesIndex) => {
                  const value = datum.values[s.key] ?? 0;
                  if (value <= 0) return null;

                  const height = Math.max(0, plot.bottom - scale.y(value));
                  const x = stacked ? groupLeft : groupLeft + seriesIndex * groupWidth;
                  const y = stacked ? stackBottom - height : plot.bottom - height;
                  if (stacked) stackBottom -= height;

                  return (
                    <path
                      key={s.key}
                      d={barPath(x, y, groupWidth, height, Math.min(BAR.radius, groupWidth / 2))}
                      fill={`url(#${gradientId}-${s.key})`}
                      stroke={s.color.stroke}
                      strokeOpacity={BAR.strokeOpacity}
                      strokeWidth={BAR.strokeWidth}
                    />
                  );
                })}
              </g>
            );
          })}

          <rect
            x={plot.left}
            y={plot.top}
            width={plot.width}
            height={plot.height}
            fill="transparent"
            onMouseMove={(event) => track(event, indexAt)}
            onMouseLeave={clear}
          />
        </svg>
      ) : null}

      {hover && data[hover.index] ? (
        <ChartTooltip
          x={hover.x}
          y={hover.y}
          containerWidth={size.width}
          title={data[hover.index].fullLabel}
          rows={visible
            .filter((s) => (data[hover.index].values[s.key] ?? 0) > 0)
            .map((s) => ({
              key: s.key,
              label: s.label,
              value: formatPoint(data[hover.index].values[s.key] ?? 0),
              color: s.color,
            }))}
          total={
            showTotal
              ? formatPoint(visible.reduce((sum, s) => sum + (data[hover.index].values[s.key] ?? 0), 0))
              : undefined
          }
        />
      ) : null}
    </div>
  );
}
