"use client";

import { useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { axisTicks, formatTick, type InsightSeries } from "./insight-data";
import type { ChartType } from "@/types/acalys-board";

/**
 * Charts for insight widgets.
 *
 * Hand-drawn SVG rather than a charting dependency: these are four small,
 * fully-specified shapes, and every one of them has to inherit the dashboard's
 * theme tokens and respond to the widget's own resize. Pulling in a library to
 * draw a bar and an axis would cost more than it saves.
 */

const SERIES_COLORS = [
  "#2dd4bf",
  "#60a5fa",
  "#f59e0b",
  "#a78bfa",
  "#f472b6",
  "#34d399",
  "#fb7185",
];

const PAD = { top: 12, right: 12, bottom: 26, left: 40 };

export function InsightChart({ chart, series }: { chart: ChartType; series: InsightSeries }) {
  if (chart === "text") return <TextChart series={series} />;
  if (chart === "pie") return <PieChart series={series} />;
  return <CartesianChart chart={chart} series={series} />;
}

/** Grand total per series -- what the "Text" chart type reduces the window to. */
function totals(series: InsightSeries): number[] {
  return series.seriesNames.map((_, index) =>
    series.points.reduce((sum, point) => sum + (point.values[index] ?? 0), 0),
  );
}

function TextChart({ series }: { series: InsightSeries }) {
  const sums = totals(series);
  return (
    <div className="flex h-full flex-wrap items-center justify-center gap-x-10 gap-y-4 px-4">
      {series.seriesNames.map((name, index) => (
        <div key={name} className="text-center">
          <div className="text-3xl font-semibold tabular-nums text-white">
            {formatTick(sums[index])}
          </div>
          <div className="mt-1 text-xs text-white/45">{name}</div>
        </div>
      ))}
    </div>
  );
}

function PieChart({ series }: { series: InsightSeries }) {
  const sums = totals(series);
  const total = sums.reduce((sum, value) => sum + value, 0);
  if (total === 0) return null;

  const radius = 70;

  // Offsets are accumulated before the map rather than inside it: reassigning a
  // running total while rendering makes the output depend on evaluation order,
  // which is exactly what the lint rule about render purity is guarding.
  const slices = sums.reduce<{ start: number; end: number; value: number }[]>(
    (acc, value) => {
      const start = acc.length > 0 ? acc[acc.length - 1].end : -Math.PI / 2;
      return [...acc, { start, end: start + (value / total) * Math.PI * 2, value }];
    },
    [],
  );

  return (
    <div className="flex h-full items-center justify-center gap-6 px-4">
      <svg viewBox="-80 -80 160 160" className="h-[150px] w-[150px] shrink-0" role="img">
        {slices.map((slice, index) => {
          const angle = slice.end - slice.start;
          // A single non-zero series is a full circle, which an arc path cannot
          // express -- its start and end points coincide.
          const path =
            slice.value === total
              ? `M 0 ${-radius} A ${radius} ${radius} 0 1 1 -0.01 ${-radius} Z`
              : [
                  "M 0 0",
                  `L ${(radius * Math.cos(slice.start)).toFixed(3)} ${(radius * Math.sin(slice.start)).toFixed(3)}`,
                  `A ${radius} ${radius} 0 ${angle > Math.PI ? 1 : 0} 1 ${(radius * Math.cos(slice.end)).toFixed(3)} ${(radius * Math.sin(slice.end)).toFixed(3)}`,
                  "Z",
                ].join(" ");
          return (
            <path
              key={series.seriesNames[index]}
              d={path}
              fill={SERIES_COLORS[index % SERIES_COLORS.length]}
            />
          );
        })}
      </svg>
      <Legend series={series} values={sums} />
    </div>
  );
}

function Legend({ series, values }: { series: InsightSeries; values?: number[] }) {
  if (series.seriesNames.length <= 1 && !values) return null;
  return (
    <ul className="min-w-0 space-y-1.5">
      {series.seriesNames.map((name, index) => (
        <li key={name} className="flex items-center gap-2 text-xs text-white/60">
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ background: SERIES_COLORS[index % SERIES_COLORS.length] }}
          />
          <span className="truncate">{name}</span>
          {values ? (
            <span className="ml-auto tabular-nums text-white/80">{formatTick(values[index])}</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function CartesianChart({ chart, series }: { chart: ChartType; series: InsightSeries }) {
  const clipId = useId();
  const hostRef = useRef<HTMLDivElement>(null);
  const [dimensions, setDimensions] = useState({ width: 600, height: 220 });
  const [tooltip, setTooltip] = useState<{ index: number; x: number; y: number } | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const update = () => {
      const rect = host.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setDimensions({ width: Math.round(rect.width), height: Math.round(rect.height) });
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  // Drawing in the actual widget dimensions keeps text, bars, and axes at
  // their intended proportions instead of scaling a fixed 600×220 picture.
  const width = Math.max(240, dimensions.width);
  const height = Math.max(160, dimensions.height);
  const plotWidth = width - PAD.left - PAD.right;
  const plotHeight = height - PAD.top - PAD.bottom;

  const max = Math.max(
    ...series.points.flatMap((point) => point.values),
    // A flat-zero window still needs an axis to be readable.
    1,
  );
  const ticks = axisTicks(max);
  const y = (value: number) => PAD.top + plotHeight - (value / max) * plotHeight;

  const count = series.points.length;
  const slot = count > 0 ? plotWidth / count : plotWidth;
  const seriesCount = Math.max(series.seriesNames.length, 1);
  const barWidth = Math.max(2, Math.min(14, (slot * 0.6) / seriesCount));

  // Enough labels to orient without overlapping: the axis is unreadable long
  // before thirty dates fit across it.
  const labelEvery = Math.max(1, Math.ceil(count / 6));

  const moveTooltip = (index: number, event: ReactPointerEvent<SVGRectElement>) => {
    const host = hostRef.current?.getBoundingClientRect();
    if (!host) return;
    setTooltip({
      index,
      x: Math.min(host.width - 90, Math.max(90, event.clientX - host.left)),
      y: Math.min(host.height - 72, Math.max(12, event.clientY - host.top + 12)),
    });
  };

  return (
    <div ref={hostRef} className="relative flex h-full min-h-0 flex-col">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-full w-full"
        role="img"
        aria-label="Insight chart"
        onPointerLeave={() => setTooltip(null)}
      >
        <defs>
          <clipPath id={clipId}>
            <rect x={PAD.left} y={PAD.top} width={plotWidth} height={plotHeight} />
          </clipPath>
        </defs>

        {ticks.map((tick) => (
          <g key={tick}>
            <line
              x1={PAD.left}
              x2={width - PAD.right}
              y1={y(tick)}
              y2={y(tick)}
              stroke="#27272a"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
            <text
              x={PAD.left - 6}
              y={y(tick) + 3}
              textAnchor="end"
              className="fill-white/35"
              style={{ fontSize: 9 }}
            >
              {formatTick(tick)}
            </text>
          </g>
        ))}

        <g clipPath={`url(#${clipId})`}>
          {chart === "bar"
            ? series.points.flatMap((point, pointIndex) =>
                point.values.map((value, seriesIndex) => {
                  if (value === 0) return null;
                  const groupWidth = barWidth * seriesCount;
                  const x =
                    PAD.left + slot * pointIndex + slot / 2 - groupWidth / 2 + barWidth * seriesIndex;
                  return (
                    <rect
                      key={`${point.label}-${seriesIndex}`}
                      x={x}
                      y={y(value)}
                      width={barWidth}
                      height={PAD.top + plotHeight - y(value)}
                      fill={SERIES_COLORS[seriesIndex % SERIES_COLORS.length]}
                    />
                  );
                }),
              )
            : series.seriesNames.map((name, seriesIndex) => (
                <polyline
                  key={name}
                  fill="none"
                  stroke={SERIES_COLORS[seriesIndex % SERIES_COLORS.length]}
                  strokeWidth={2}
                  vectorEffect="non-scaling-stroke"
                  points={series.points
                    .map(
                      (point, pointIndex) =>
                        `${PAD.left + slot * pointIndex + slot / 2},${y(point.values[seriesIndex] ?? 0)}`,
                    )
                    .join(" ")}
                />
              ))}
        </g>

        <line
          x1={PAD.left}
          x2={width - PAD.right}
          y1={PAD.top + plotHeight}
          y2={PAD.top + plotHeight}
          stroke="#3f3f46"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />

        {series.points.map((point, index) =>
          index % labelEvery === 0 ? (
            <text
              key={point.label}
              x={PAD.left + slot * index + slot / 2}
              y={height - 8}
              textAnchor="middle"
              className="fill-white/35"
              style={{ fontSize: 9 }}
            >
              {point.label}
            </text>
          ) : null,
        )}

        {/* One transparent hit area per date makes hovering work over gaps and
            reports every series, rather than only the individual bar under the pointer. */}
        {series.points.map((point, index) => (
          <rect
            key={`hit-${point.label}-${index}`}
            x={PAD.left + slot * index}
            y={PAD.top}
            width={slot}
            height={plotHeight}
            fill="transparent"
            onPointerEnter={(event) => moveTooltip(index, event)}
            onPointerMove={(event) => moveTooltip(index, event)}
          />
        ))}
      </svg>

      {tooltip && series.points[tooltip.index] ? (
        <div
          role="tooltip"
          className="pointer-events-none absolute z-20 min-w-32 -translate-x-1/2 rounded-md border border-zinc-700 bg-neutral-950/95 px-3 py-2 text-xs text-white shadow-xl"
          style={{
            left: tooltip.x,
            top: tooltip.y,
          }}
        >
          <p className="mb-1.5 font-medium text-white">{series.points[tooltip.index].label}</p>
          <div className="space-y-1">
            {series.seriesNames.map((name, seriesIndex) => (
              <div key={name} className="flex items-center justify-between gap-4">
                <span className="flex min-w-0 items-center gap-1.5 text-white/60">
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ background: SERIES_COLORS[seriesIndex % SERIES_COLORS.length] }}
                  />
                  <span className="truncate">{name}</span>
                </span>
                <span className="font-medium tabular-nums text-white">
                  {formatTick(series.points[tooltip.index].values[seriesIndex] ?? 0)}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {series.seriesNames.length > 1 ? (
        <div className="shrink-0 px-4 pb-2">
          <Legend series={series} />
        </div>
      ) : null}
    </div>
  );
}
