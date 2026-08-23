/**
 * Scale and path maths shared by every chart in the metrics kit.
 * Pure functions — no React, no DOM, trivially testable.
 */

export type Point = { x: number; y: number };

/** Nice round step sizes, so an axis reads 0 / 0.5 / 1 rather than 0 / 0.43 / 0.86. */
const STEP_MULTIPLES = [1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10];

export type LinearScale = {
  max: number;
  ticks: number[];
  /** Value → pixel, top-down. */
  y: (value: number) => number;
};

/**
 * Builds a linear y scale over `[0, max]`, rounded up to a readable step.
 * `tickCount` counts the zero line, matching the live dashboard's 5 gridlines.
 */
export function linearScale(
  rawMax: number,
  top: number,
  bottom: number,
  tickCount = 5,
): LinearScale {
  const divisions = Math.max(1, tickCount - 1);
  const target = rawMax > 0 ? rawMax / divisions : 1 / divisions;
  const magnitude = Math.pow(10, Math.floor(Math.log10(target)));
  const normalized = target / magnitude;
  const step = (STEP_MULTIPLES.find((m) => normalized <= m + 1e-9) ?? 10) * magnitude;
  const max = step * divisions;
  const ticks = Array.from({ length: tickCount }, (_, i) => Number((step * i).toPrecision(12)));

  return {
    max,
    ticks,
    y: (value: number) => bottom - (value / max) * (bottom - top),
  };
}

/** Evenly spaced x positions with the first and last point on the axis ends. */
export function pointScale(count: number, left: number, right: number): (i: number) => number {
  if (count <= 1) return () => (left + right) / 2;
  const step = (right - left) / (count - 1);
  return (i: number) => left + i * step;
}

export type BandScale = {
  /** Left edge of band `i`. */
  start: (i: number) => number;
  /** Centre of band `i`. */
  center: (i: number) => number;
  width: number;
  bandWidth: number;
};

/** Categorical x scale for bar charts. */
export function bandScale(count: number, left: number, right: number, gap: number, maxWidth: number): BandScale {
  const bandWidth = count > 0 ? (right - left) / count : right - left;
  const width = Math.max(1, Math.min(bandWidth * (1 - gap), maxWidth));
  return {
    bandWidth,
    width,
    start: (i: number) => left + i * bandWidth,
    center: (i: number) => left + i * bandWidth + bandWidth / 2,
  };
}

/**
 * Strides that land on natural periods — days and half-days for hourly buckets,
 * weeks and fortnights for daily ones. Snapping to these stops an axis from
 * labelling every 21st hour, which reads as a random walk through the clock.
 */
const NICE_STRIDES = [1, 2, 3, 4, 6, 8, 12, 24, 36, 48, 72, 96, 120, 168, 240, 336, 720];

/** Show at most `maxTicks` labels, keeping the first one and an even stride. */
export function tickStride(count: number, maxTicks: number): number {
  const raw = Math.max(1, Math.ceil(count / Math.max(1, maxTicks)));
  return NICE_STRIDES.find((s) => s >= raw) ?? raw;
}

/**
 * Picks one decimal precision for a whole axis, so ticks read
 * `0 / 0.0015 / 0.003` instead of `0 / 0.0015 / 0.0030000000000000005`.
 */
export function axisFormatter(ticks: number[]): (value: number) => string {
  let decimals = 0;
  while (decimals < 6 && ticks.some((t) => Math.abs(t - Number(t.toFixed(decimals))) > 1e-9)) {
    decimals += 1;
  }
  return (value: number) => {
    if (Math.abs(value) >= 10_000) return `${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}k`;
    return value.toFixed(decimals);
  };
}

/**
 * Monotone cubic interpolation (Fritsch–Carlson) — the curve shape the live
 * dashboard uses. It never overshoots, so a spend chart can't dip below zero
 * between two points.
 */
export function monotonePath(points: Point[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) return `M${points[0].x},${points[0].y}`;

  const n = points.length;
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const dx = points[i + 1].x - points[i].x;
    slopes.push(dx === 0 ? 0 : (points[i + 1].y - points[i].y) / dx);
  }

  const tangents: number[] = new Array(n).fill(0);
  tangents[0] = slopes[0];
  tangents[n - 1] = slopes[n - 2];
  for (let i = 1; i < n - 1; i += 1) {
    if (slopes[i - 1] * slopes[i] <= 0) tangents[i] = 0;
    else tangents[i] = (slopes[i - 1] + slopes[i]) / 2;
  }
  // Clamp tangents so the curve stays monotone between every pair of points.
  for (let i = 0; i < n - 1; i += 1) {
    if (slopes[i] === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
      continue;
    }
    const a = tangents[i] / slopes[i];
    const b = tangents[i + 1] / slopes[i];
    const s = Math.hypot(a, b);
    if (s > 3) {
      tangents[i] = ((3 / s) * a) * slopes[i];
      tangents[i + 1] = ((3 / s) * b) * slopes[i];
    }
  }

  let d = `M${round(points[0].x)},${round(points[0].y)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const dx = (points[i + 1].x - points[i].x) / 3;
    d += `C${round(points[i].x + dx)},${round(points[i].y + dx * tangents[i])},${round(
      points[i + 1].x - dx,
    )},${round(points[i + 1].y - dx * tangents[i + 1])},${round(points[i + 1].x)},${round(points[i + 1].y)}`;
  }
  return d;
}

/** Closes a line path down to the baseline to make the filled area. */
export function areaPath(points: Point[], baseline: number): string {
  if (points.length === 0) return "";
  const line = monotonePath(points);
  const last = points[points.length - 1];
  const first = points[0];
  return `${line}L${round(last.x)},${round(baseline)}L${round(first.x)},${round(baseline)}Z`;
}

/** Bar path with rounded top corners only, exactly like the live chart. */
export function barPath(x: number, y: number, width: number, height: number, radius: number): string {
  const r = Math.max(0, Math.min(radius, width / 2, height));
  const bottom = y + height;
  return (
    `M${round(x)},${round(y + r)}` +
    `A${r},${r},0,0,1,${round(x + r)},${round(y)}` +
    `L${round(x + width - r)},${round(y)}` +
    `A${r},${r},0,0,1,${round(x + width)},${round(y + r)}` +
    `L${round(x + width)},${round(bottom)}` +
    `L${round(x)},${round(bottom)}Z`
  );
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
