"use client";

/**
 * A summary tile: headline figure over an inset trend chart, tinted by the
 * series colour. Hovering lifts the tint, brightens the chart and blooms the
 * corner glows — the same response the live dashboard has.
 */

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { CHART_COLORS, hexToRgba, type ChartColorName } from "./charts/chart-theme";

/** The faint plus-grid the cards are textured with, inlined as a data URI. */
const NOISE_PATTERN =
  "url(\"data:image/svg+xml,%3Csvg width='60' height='60' viewBox='0 0 60 60' xmlns='http://www.w3.org/2000/svg'%3E%3Cg fill='none' fill-rule='evenodd'%3E%3Cg fill='%23000000' fill-opacity='0.05'%3E%3Cpath d='M36 34v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zm0-30V0h-2v4h-4v2h4v4h2V6h4V4h-4zM6 34v-4H4v4H0v2h4v4h2v-4h4v-2H6zM6 4V0H4v4H0v2h4v4h2V6h4V4H6z'/%3E%3C/g%3E%3C/g%3E%3C/svg%3E\")";

type MetricCardProps = {
  title: string;
  value: string;
  color: ChartColorName;
  /** The inset chart, or an empty state. */
  children: ReactNode;
  className?: string;
};

export function MetricCard({ title, value, color, children, className }: MetricCardProps) {
  const accent = CHART_COLORS[color];

  return (
    <div
      className={cn(
        "group relative flex h-full min-h-[220px] w-full flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-sm backdrop-blur-sm transition-colors duration-300 hover:border-primary/30 hover:shadow-md",
        className,
      )}
      style={{ boxShadow: `${hexToRgba(accent.stroke, 0.15)} 0px 20px 40px -20px` }}
    >
      <div
        aria-hidden
        className="absolute inset-0 opacity-[0.08] transition-opacity duration-300 group-hover:opacity-[0.15]"
        style={{ backgroundImage: `linear-gradient(135deg, ${accent.from}, ${accent.to})` }}
      />
      <div aria-hidden className="absolute inset-0 opacity-[0.02]" style={{ backgroundImage: NOISE_PATTERN }} />

      <div className="relative z-10 flex flex-1 flex-col p-6">
        <h3 className="mb-2 text-sm font-medium leading-5 text-white/60 transition-colors duration-300 group-hover:text-white/80">
          {title}
        </h3>
        <div className="mb-4 flex items-baseline gap-2">
          <p className="font-mono text-3xl font-bold leading-9 tabular-nums md:text-4xl md:leading-10">{value}</p>
        </div>
        <div className="relative min-h-[120px] w-full flex-1 opacity-60 transition-opacity duration-300 group-hover:opacity-100">
          {children}
        </div>
      </div>

      <div
        aria-hidden
        className="absolute -right-8 -top-8 h-32 w-32 rounded-full blur-3xl transition-transform duration-500 group-hover:scale-150"
        style={{ backgroundImage: "linear-gradient(to bottom right, rgba(55,170,157,0.1), rgba(55,170,157,0.05))" }}
      />
      <div
        aria-hidden
        className="absolute -bottom-4 -left-4 h-24 w-24 rounded-full blur-2xl transition-transform duration-500 group-hover:scale-150"
        style={{ backgroundImage: "linear-gradient(to right top, rgba(55,170,157,0.1), rgba(55,170,157,0.05))" }}
      />
    </div>
  );
}
