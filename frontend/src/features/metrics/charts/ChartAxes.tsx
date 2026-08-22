"use client";

import { AXIS } from "./chart-theme";

export type PlotRect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

/** Builds the drawable rectangle inside a measured container. */
export function plotRect(
  width: number,
  height: number,
  margin: { top: number; right: number; bottom: number; left: number },
): PlotRect {
  const left = margin.left;
  const top = margin.top;
  const right = Math.max(left + 1, width - margin.right);
  const bottom = Math.max(top + 1, height - margin.bottom);
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

export type AxisTick = { position: number; label: string };

type ChartAxesProps = {
  plot: PlotRect;
  /** Horizontal gridlines and left-hand labels. */
  yTicks: AxisTick[];
  /** Bottom labels; positions are absolute x pixels. */
  xTicks: AxisTick[];
  xLabel?: string;
  yLabel?: string;
  /** Long category names are laid at -45° the way the live dashboard does. */
  rotateXTicks?: boolean;
};

/**
 * Grid, axis lines, ticks and axis titles. Purely presentational — the chart
 * that owns the scales passes in already-positioned ticks.
 */
export function ChartAxes({ plot, yTicks, xTicks, xLabel, yLabel, rotateXTicks }: ChartAxesProps) {
  return (
    <g>
      {/* Horizontal gridlines only, dashed, like the source charts. */}
      {yTicks.map((tick) => (
        <line
          key={`grid-${tick.label}`}
          x1={plot.left}
          x2={plot.right}
          y1={tick.position}
          y2={tick.position}
          stroke={AXIS.gridStroke}
          strokeOpacity={AXIS.gridOpacity}
          strokeDasharray={AXIS.gridDash}
          fill="none"
        />
      ))}

      <line
        x1={plot.left}
        x2={plot.right}
        y1={plot.bottom}
        y2={plot.bottom}
        stroke={AXIS.lineStroke}
        strokeOpacity={AXIS.lineOpacity}
      />
      <line
        x1={plot.left}
        x2={plot.left}
        y1={plot.top}
        y2={plot.bottom}
        stroke={AXIS.lineStroke}
        strokeOpacity={AXIS.lineOpacity}
      />

      {yTicks.map((tick) => (
        <g key={`y-${tick.label}`}>
          <line
            x1={plot.left - AXIS.tickLength}
            x2={plot.left}
            y1={tick.position}
            y2={tick.position}
            stroke={AXIS.lineStroke}
            strokeOpacity={AXIS.tickLineOpacity}
          />
          <text
            x={plot.left - AXIS.tickLength - 2}
            y={tick.position}
            textAnchor="end"
            dominantBaseline="middle"
            fontSize={AXIS.tickFontSize}
            fill={AXIS.tickFill}
            opacity={AXIS.tickOpacity}
          >
            {tick.label}
          </text>
        </g>
      ))}

      {xTicks.map((tick) => (
        <g key={`x-${tick.label}-${tick.position}`}>
          <line
            x1={tick.position}
            x2={tick.position}
            y1={plot.bottom}
            y2={plot.bottom + AXIS.tickLength}
            stroke={AXIS.lineStroke}
            strokeOpacity={AXIS.tickLineOpacity}
          />
          <text
            x={tick.position}
            y={plot.bottom + AXIS.tickLength + (rotateXTicks ? 2 : 9)}
            textAnchor={rotateXTicks ? "end" : "middle"}
            fontSize={AXIS.tickFontSize}
            fill={AXIS.tickFill}
            opacity={AXIS.tickOpacity}
            transform={
              rotateXTicks
                ? `rotate(-45, ${tick.position}, ${plot.bottom + AXIS.tickLength + 2})`
                : undefined
            }
          >
            {tick.label}
          </text>
        </g>
      ))}

      {xLabel ? (
        <text
          x={(plot.left + plot.right) / 2}
          y={plot.bottom + (rotateXTicks ? 56 : 30)}
          textAnchor="middle"
          fontSize={AXIS.labelFontSize}
          fontWeight={500}
          fill={AXIS.labelFill}
          opacity={AXIS.labelOpacity}
        >
          {xLabel}
        </text>
      ) : null}

      {yLabel ? (
        <text
          x={10}
          y={(plot.top + plot.bottom) / 2}
          textAnchor="middle"
          fontSize={AXIS.labelFontSize}
          fontWeight={500}
          fill={AXIS.labelFill}
          opacity={AXIS.labelOpacity}
          transform={`rotate(-90, 10, ${(plot.top + plot.bottom) / 2})`}
        >
          {yLabel}
        </text>
      ) : null}
    </g>
  );
}
