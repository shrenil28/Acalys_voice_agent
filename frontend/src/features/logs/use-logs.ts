"use client";

/**
 * Filter state for one Logs tab. Fixture-backed tabs keep the deterministic
 * metrics clock; Calls opts into the real UTC wall clock without forcing a
 * clock migration onto unrelated tabs.
 */

import { useEffect, useMemo, useState } from "react";
import {
  RANGE_PRESETS,
  formatRangeLabel,
  partsFromRange,
  rangeFromParts,
  resolveRange,
  toDayInput,
  type CustomRangeParts,
} from "@/features/metrics/metrics-aggregate";
import type { DateRange, RangePresetKey } from "@/types/acalys-metrics";
import type { LogOwner } from "@/types/acalys-logs";

const DAY = 86_400_000;
const REAL_ALL_TIME_START = Date.UTC(2000, 0, 1);

function startOfUtcDay(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function liveRange(preset: RangePresetKey, nowMs: number): DateRange {
  const today = startOfUtcDay(nowMs);
  const month = new Date(nowMs);
  const thisMonth = Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1);
  const asRange = (start: number, end: number): DateRange => ({
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
  });
  switch (preset) {
    case "today": return asRange(today, nowMs);
    case "yesterday": return asRange(today - DAY, today);
    case "7d": return asRange(nowMs - 7 * DAY, nowMs);
    case "14d": return asRange(nowMs - 14 * DAY, nowMs);
    case "30d": return asRange(nowMs - 30 * DAY, nowMs);
    case "90d": return asRange(nowMs - 90 * DAY, nowMs);
    case "month": return asRange(thisMonth, nowMs);
    case "all":
    default:
      return asRange(REAL_ALL_TIME_START, nowMs);
  }
}

export function useLogFilters({
  defaultPreset = "7d",
  defaultActiveFilters,
  defaultColumns,
  clock = "fixture",
}: {
  defaultPreset?: RangePresetKey;
  defaultActiveFilters: string[];
  defaultColumns: string[];
  clock?: "fixture" | "real";
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const resolvePreset = (preset: RangePresetKey, at = nowMs) =>
    clock === "real" ? liveRange(preset, at) : resolveRange(preset);

  const [preset, setPreset] = useState<RangePresetKey>(defaultPreset);
  const [customParts, setCustomParts] = useState<CustomRangeParts>(() =>
    partsFromRange(clock === "real" ? liveRange(defaultPreset, Date.now()) : resolveRange(defaultPreset)),
  );
  const [owners, setOwners] = useState<string[]>([]);
  const [activeFilters, setActiveFilters] = useState<string[]>(defaultActiveFilters);
  const [columns, setColumns] = useState<string[]>(defaultColumns);

  useEffect(() => {
    if (clock !== "real") return;
    const refresh = () => setNowMs(Date.now());
    const timer = window.setInterval(refresh, 60_000);
    return () => window.clearInterval(timer);
  }, [clock]);

  const range = useMemo(
    () => (preset === "custom" ? rangeFromParts(customParts) : resolvePreset(preset)),
    // nowMs intentionally advances real preset windows and calendar bounds; fixture mode is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [preset, customParts, clock, nowMs],
  );

  const presetLabel =
    preset === "custom"
      ? formatRangeLabel(range)
      : (RANGE_PRESETS.find((p) => p.key === preset)?.label ?? "Time Range");

  return {
    preset,
    setPreset,
    range,
    presetLabel,
    rangeBounds: clock === "real"
      ? { min: toDayInput(REAL_ALL_TIME_START), max: toDayInput(nowMs) }
      : undefined,
    applyCustomRange: (parts: CustomRangeParts) => {
      setCustomParts(parts);
      setPreset("custom");
    },
    owners,
    setOwners,
    activeFilters,
    toggleFilter: (name: string) =>
      setActiveFilters((prev) => (prev.includes(name) ? prev.filter((f) => f !== name) : [...prev, name])),
    columns,
    toggleColumn: (name: string) =>
      setColumns((prev) => (prev.includes(name) ? prev.filter((c) => c !== name) : [...prev, name])),
  };
}

export type LogFilters = ReturnType<typeof useLogFilters>;

export function inRange(isoString: string, range: DateRange): boolean {
  const at = Date.parse(isoString);
  return at >= Date.parse(range.start) && at < Date.parse(range.end);
}

export function ownedBy(owner: LogOwner, selected: string[]): boolean {
  return selected.length === 0 || selected.includes(owner.id);
}

export function matchesText(haystack: string | null, needle: string): boolean {
  if (needle.trim() === "") return true;
  return (haystack ?? "").toLowerCase().includes(needle.trim().toLowerCase());
}
