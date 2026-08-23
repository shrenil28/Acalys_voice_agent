/**
 * Visual constants for the metrics charts.
 *
 * The numbers are read off the live dashboard's rendered SVG (tick sizes, axis
 * opacities, gradient stops, bar radius), so a chart drawn with this kit lands
 * on the same pixels as the original.
 */

export type ChartColorName =
  | "emerald"
  | "amber"
  | "violet"
  | "blue"
  | "rose"
  | "teal"
  | "sky"
  | "orange"
  | "fuchsia"
  | "lime";

export type ChartColor = {
  /** Line / bar outline. */
  stroke: string;
  /** Gradient top. */
  from: string;
  /** Gradient bottom. */
  to: string;
};

export const CHART_COLORS: Record<ChartColorName, ChartColor> = {
  emerald: { stroke: "#10b981", from: "#10b981", to: "#059669" },
  amber: { stroke: "#f59e0b", from: "#f59e0b", to: "#d97706" },
  violet: { stroke: "#8b5cf6", from: "#8b5cf6", to: "#7c3aed" },
  blue: { stroke: "#3b82f6", from: "#3b82f6", to: "#2563eb" },
  rose: { stroke: "#f43f5e", from: "#f43f5e", to: "#e11d48" },
  teal: { stroke: "#14b8a6", from: "#14b8a6", to: "#0d9488" },
  sky: { stroke: "#0ea5e9", from: "#0ea5e9", to: "#0284c7" },
  orange: { stroke: "#fb923c", from: "#fb923c", to: "#ea580c" },
  fuchsia: { stroke: "#d946ef", from: "#d946ef", to: "#c026d3" },
  lime: { stroke: "#84cc16", from: "#84cc16", to: "#65a30d" },
};

/** Assignment order for series that are discovered at runtime (ended reasons). */
export const CATEGORICAL_ORDER: ChartColorName[] = [
  "emerald",
  "violet",
  "amber",
  "blue",
  "rose",
  "teal",
  "sky",
  "orange",
  "fuchsia",
  "lime",
];

export function colorAt(index: number): ChartColor {
  return CHART_COLORS[CATEGORICAL_ORDER[index % CATEGORICAL_ORDER.length]];
}

/** `#10b981` → `rgba(16,185,129,0.15)`, for the cards' coloured drop shadow. */
export function hexToRgba(hex: string, alpha: number): string {
  const value = hex.replace("#", "");
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

export const AXIS = {
  tickFontSize: 9,
  tickFill: "#a1a1aa",
  tickOpacity: 0.78,
  tickLength: 6,
  labelFontSize: 11,
  labelFill: "#ffffff",
  labelOpacity: 0.82,
  lineStroke: "#ffffff",
  lineOpacity: 0.22,
  tickLineOpacity: 0.16,
  gridStroke: "rgba(49,49,53,0.5)",
  gridOpacity: 0.24,
  gridDash: "3 3",
} as const;

export const AREA = {
  strokeWidth: 2,
  strokeOpacity: 0.92,
  fillOpacity: 0.9,
  /** Gradient stops, matching the live chart's 5% / 95% ramp. */
  fromOpacity: 0.8,
  toOpacity: 0.3,
  dotRadius: 3,
} as const;

export const BAR = {
  radius: 4,
  strokeWidth: 1,
  strokeOpacity: 0.72,
  fromOpacity: 0.82,
  toOpacity: 0.58,
  /** Share of a band left empty between bars. */
  gap: 0.28,
  maxWidth: 42,
} as const;

/** Plot insets. Compact is the summary-card chart; full is a Call Analysis panel. */
export const MARGIN = {
  compact: { top: 26, right: 16, bottom: 40, left: 38 },
  full: { top: 20, right: 20, bottom: 62, left: 44 },
} as const;

export type ChartMargin = { top: number; right: number; bottom: number; left: number };
