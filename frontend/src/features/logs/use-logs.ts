"use client";

/**
 * Filter state for one Logs tab. Fixture-backed tabs keep the deterministic
 * metrics clock; Calls opts into the real UTC wall clock without forcing a
 * clock migration onto unrelated tabs.
 */

import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useUrlBatch, useUrlList, useUrlListWithDefault, useUrlTab } from "@/lib/url-state";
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

/** The preset keys, as a value, so the URL is validated against the list the picker offers. */
const RANGE_PRESET_KEYS = [...RANGE_PRESETS.map((p) => p.key), "custom"] as RangePresetKey[];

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
  const searchParams = useSearchParams();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const resolvePreset = (preset: RangePresetKey, at = nowMs) =>
    clock === "real" ? liveRange(preset, at) : resolveRange(preset);

  // All of this lives on the URL, so reloading a Logs tab returns the view that was being
  // read rather than resetting to the defaults.
  const [preset, setPreset] = useUrlTab<RangePresetKey>("range", RANGE_PRESET_KEYS, defaultPreset);
  const writeParams = useUrlBatch();
  const [owners, setOwners] = useUrlList("owners");
  const [activeFilters, setActiveFilters] = useUrlListWithDefault("filters", defaultActiveFilters);
  const [columns, setColumns] = useUrlListWithDefault("cols", defaultColumns);

  // A custom range is stored as its resolved bounds rather than as the four form fields, so
  // the URL carries the range itself and the picker's inputs are derived from it.
  const customFrom = searchParams.get("from");
  const customTo = searchParams.get("to");
  const customParts = useMemo<CustomRangeParts>(() => {
    if (customFrom && customTo) {
      const start = Date.parse(customFrom);
      const end = Date.parse(customTo);
      if (Number.isFinite(start) && Number.isFinite(end)) {
        return partsFromRange({ start: customFrom, end: customTo });
      }
    }
    // Seeds the picker's inputs before a custom range has been chosen.
    return partsFromRange(clock === "real" ? liveRange(defaultPreset, Date.now()) : resolveRange(defaultPreset));
  }, [customFrom, customTo, clock, defaultPreset]);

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
      // One navigation, not three: written separately, each write would read the params from
      // before the previous one committed and the earlier values would be dropped.
      const bounds = rangeFromParts(parts);
      writeParams({ range: "custom", from: bounds.start, to: bounds.end });
    },
    owners,
    setOwners,
    activeFilters,
    toggleFilter: (name: string) =>
      setActiveFilters(
        activeFilters.includes(name) ? activeFilters.filter((f) => f !== name) : [...activeFilters, name],
      ),
    columns,
    toggleColumn: (name: string) =>
      setColumns(columns.includes(name) ? columns.filter((c) => c !== name) : [...columns, name]),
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
