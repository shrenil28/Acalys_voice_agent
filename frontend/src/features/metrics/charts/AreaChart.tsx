"use client";

/**
 * Gradient area chart — the shape used by the four summary cards and the
 * concurrency panel. Draws at the container's measured pixel size (no stretched
 * viewBox), so labels stay 9px and strokes stay 2px at every panel width.
 */

import { useId, useRef } from "react";
import { cn } from "@/lib/utils";
import type { ChartDatum } from "../metrics-aggregate";
import { ChartAxes, plotRect, type AxisTick } from "./ChartAxes";
import { ChartEmpty, ChartLegend, ChartTooltip, useHoverIndex, type LegendItem } from "./chart-parts";
import { areaPath, axisFormatter, linearScale, monotonePath, pointScale, tickStride } from "./chart-scales";
import { AREA, AXIS, MARGIN, type ChartColor, type ChartMargin } from "./chart-theme";
import { useElementSize } from "@/hooks/use-element-size";

export type ChartSeries = { key: string; label: string; color: ChartColor };

type AreaChartProps = {
  data: ChartDatum[];
  series: ChartSeries[];
  /** `compact` is the summary-card inset; `full` is a Call Analysis panel. */
  variant?: "compact" | "full";
  margin?: ChartMargin;
  xLabel?: string;
  yLabel?: string;
  /** Card charts label the axis with ISO dates, analysis panels with `Aug 17`. */
  tickFormat?: "short" | "iso";
  maxXTicks?: number;
  formatValue?: (value: number) => string;
  showLegend?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
  className?: string;
};

export function AreaChart({
  data,
  series,
  variant = "compact",
  margin,
  xLabel,
  yLabel,
  tickFormat = "short",
  maxXTicks,
  formatValue,
  showLegend = false,
  emptyTitle,
  emptyDescription,
  className,
}: AreaChartProps) {
  const gradientId = useId();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const { ref, size } = useElementSize<HTMLDivElement>();
  const { hover, track, clear } = useHoverIndex(svgRef);

  const { ref: legendRef, size: legendSize } = useElementSize<HTMLDivElement>();

  const hasData = data.some((d) => series.some((s) => (d.values[s.key] ?? 0) > 0));
  const base = margin ?? MARGIN[variant];
  // The legend floats over the plot, so the plot starts below whatever it took.
  const box = { ...base, top: base.top + (showLegend ? legendSize.height + 6 : 0) };
  const plot = plotRect(size.width, size.height, box);
  const ready = size.width > box.left + box.right + 10 && size.height > box.top + box.bottom + 10;

  const rawMax = Math.max(...data.flatMap((d) => series.map((s) => d.values[s.key] ?? 0)), 0);
  const scale = linearScale(rawMax, plot.top, plot.bottom);
  const formatAxis = axisFormatter(scale.ticks);
  const formatPoint = formatValue ?? formatAxis;
  const xAt = pointScale(data.length, plot.left, plot.right);

  /* Tick density follows the measured width: an ISO date needs ~64px, a short
   * one ~46px. Without this, a narrow card runs its labels into each other. */
  const fitTicks = Math.max(2, Math.floor(plot.width / (tickFormat === "iso" ? 64 : 46)));
  const stride = tickStride(data.length, Math.min(maxXTicks ?? Number.POSITIVE_INFINITY, fitTicks));
  const xTicks: AxisTick[] = data
    .map((datum, i) => ({ position: xAt(i), label: tickFormat === "iso" ? datum.isoLabel : datum.label, i }))
    .filter((tick) => tick.i % stride === 0);
  const yTicks: AxisTick[] = scale.ticks.map((value) => ({ position: scale.y(value), label: formatAxis(value) }));

  const legend: LegendItem[] = series.map((s) => ({ key: s.key, label: s.label, color: s.color }));

  /** Nearest data index for a pointer x, or -1 outside the plot. */
  const indexAt = (localX: number) => {
    if (data.length === 0 || localX < plot.left - 8 || localX > plot.right + 8) return -1;
    if (data.length === 1) return 0;
    const step = plot.width / (data.length - 1);
    return Math.min(data.length - 1, Math.max(0, Math.round((localX - plot.left) / step)));
  };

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
          <ChartLegend items={legend} />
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
                <stop offset="5%" stopColor={s.color.from} stopOpacity={AREA.fromOpacity} />
                <stop offset="95%" stopColor={s.color.to} stopOpacity={AREA.toOpacity} />
              </linearGradient>
            ))}
          </defs>

          <ChartAxes plot={plot} xTicks={xTicks} yTicks={yTicks} xLabel={xLabel} yLabel={yLabel} />

          {series.map((s) => {
            const points = data.map((datum, i) => ({ x: xAt(i), y: scale.y(datum.values[s.key] ?? 0) }));
            return (
              <g key={s.key}>
                <path d={areaPath(points, plot.bottom)} fill={`url(#${gradientId}-${s.key})`} fillOpacity={AREA.fillOpacity} stroke="none" />
                <path
                  d={monotonePath(points)}
                  fill="none"
                  stroke={s.color.stroke}
                  strokeWidth={AREA.strokeWidth}
                  strokeOpacity={AREA.strokeOpacity}
                  strokeLinecap="round"
                />
                {/* A single bucket has no line to read, so it gets a dot. */}
                {points.length === 1 ? (
                  <circle
                    cx={points[0].x}
                    cy={points[0].y}
                    r={AREA.dotRadius}
                    fill={`url(#${gradientId}-${s.key})`}
                    stroke={s.color.stroke}
                    strokeWidth={AREA.strokeWidth}
                  />
                ) : null}
              </g>
            );
          })}

          {hover ? (
            <g pointerEvents="none">
              <line
                x1={xAt(hover.index)}
                x2={xAt(hover.index)}
                y1={plot.top}
                y2={plot.bottom}
                stroke={AXIS.lineStroke}
                strokeOpacity={0.28}
                strokeDasharray="3 3"
              />
              {series.map((s) => (
                <circle
                  key={s.key}
                  cx={xAt(hover.index)}
                  cy={scale.y(data[hover.index].values[s.key] ?? 0)}
                  r={AREA.dotRadius + 1}
                  fill="#0a0a0a"
                  stroke={s.color.stroke}
                  strokeWidth={AREA.strokeWidth}
                />
              ))}
            </g>
          ) : null}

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
          rows={series.map((s) => ({
            key: s.key,
            label: s.label,
            value: formatPoint(data[hover.index].values[s.key] ?? 0),
            color: s.color,
          }))}
        />
      ) : null}
    </div>
  );
}
