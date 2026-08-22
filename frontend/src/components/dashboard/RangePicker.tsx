"use client";

/**
 * The date-range control, shared by the Metrics filter bar and the Logs filter
 * rows: quick presets, a two-month calendar with the selected
 * span highlighted, and a start/end time for the two edge days.
 *
 * Selection works like every range calendar: the first click sets the start, the
 * second closes the range, and the run between them is banded so the choice is
 * readable at a glance. Everything is UTC — the dataset is UTC and keeping the
 * picker in the same frame means the labels always match the buckets.
 */

import { useMemo, useRef, useState } from "react";
import { Calendar, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { dropClasses, pickDropDirection, useDismiss } from "@/features/assistants/panel-primitives";
import {
  DATASET_BOUNDS,
  RANGE_PRESETS,
  partsFromRange,
  toDayInput,
  type CustomRangeParts,
} from "@/features/metrics/metrics-aggregate";
import type { DateRange, RangePresetKey } from "@/types/acalys-metrics";

const DAY = 86_400_000;
const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

/** Times offered for the range's first and last day. */
const HOURS = Array.from({ length: 24 }, (_, h) => h.toString().padStart(2, "0"));
const MINUTES = ["00", "15", "30", "45", "59"];

function startOfMonthUTC(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

function shiftMonth(ms: number, by: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + by, 1);
}

/** The 42 cells (6 weeks) a month grid draws, including its neighbours' days. */
function monthCells(monthStart: number): { day: string; ms: number; inMonth: boolean }[] {
  const first = new Date(monthStart);
  const leading = first.getUTCDay(); // Sunday-start, like the live picker
  const gridStart = monthStart - leading * DAY;
  const month = first.getUTCMonth();

  return Array.from({ length: 42 }, (_, i) => {
    const ms = gridStart + i * DAY;
    return { ms, day: toDayInput(ms), inMonth: new Date(ms).getUTCMonth() === month };
  });
}

/** Compact dark select used for the hour/minute pairs. */
function TimeSelect({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: string;
  options: string[];
  onChange: (value: string) => void;
  ariaLabel: string;
}) {
  return (
    <div className="relative">
      <select
        aria-label={ariaLabel}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-8 w-[58px] cursor-pointer appearance-none rounded-md border border-zinc-700 bg-black pl-2.5 pr-6 font-mono text-xs tabular-nums text-white outline-none transition-colors hover:border-zinc-600 focus:border-teal-500/60"
      >
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-1.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-white/40" />
    </div>
  );
}

function MonthGrid({
  monthStart,
  selection,
  hovered,
  onHover,
  onPick,
  bounds,
}: {
  monthStart: number;
  selection: { start: number; end: number | null };
  hovered: number | null;
  onHover: (ms: number | null) => void;
  onPick: (ms: number) => void;
  bounds: { min: string; max: string };
}) {
  const cells = useMemo(() => monthCells(monthStart), [monthStart]);
  const min = Date.parse(`${bounds.min}T00:00:00Z`);
  const max = Date.parse(`${bounds.max}T00:00:00Z`);

  // While only one end is set, the pointer stands in for the other one.
  const previewEnd = selection.end ?? hovered;
  const lo = previewEnd !== null ? Math.min(selection.start, previewEnd) : null;
  const hi = previewEnd !== null ? Math.max(selection.start, previewEnd) : null;

  return (
    <div>
      <div className="mb-2 grid grid-cols-7 text-center">
        {WEEKDAYS.map((weekday) => (
          <span key={weekday} className="py-1 text-[11px] font-medium text-white/35">
            {weekday}
          </span>
        ))}
      </div>

      <div className="grid grid-cols-7 gap-y-1">
        {cells.map((cell) => {
          const disabled = cell.ms < min || cell.ms > max;
          const isStart = selection.start === cell.ms;
          const isEnd = selection.end === cell.ms;
          const inRange = lo !== null && hi !== null && cell.ms >= lo && cell.ms <= hi;
          const isEdge = isStart || isEnd || cell.ms === lo || cell.ms === hi;
          // Rounded only where the band starts/ends, so a run reads as one bar.
          const bandStart = inRange && (cell.ms === lo || cell.ms - DAY < lo);
          const bandEnd = inRange && (cell.ms === hi || cell.ms + DAY > hi);

          return (
            <button
              key={cell.day}
              type="button"
              disabled={disabled}
              onMouseEnter={() => onHover(cell.ms)}
              onFocus={() => onHover(cell.ms)}
              onClick={() => onPick(cell.ms)}
              aria-label={cell.day}
              aria-pressed={isEdge}
              className={cn(
                "relative flex h-8 items-center justify-center text-sm transition-colors",
                inRange && !isEdge && "bg-teal-400/12 text-white",
                bandStart && "rounded-l-md",
                bandEnd && "rounded-r-md",
                isEdge && "rounded-md bg-teal-400/85 font-semibold text-neutral-950",
                !inRange && !disabled && "rounded-md hover:bg-white/8",
                !inRange && (cell.inMonth ? "text-white/80" : "text-white/25"),
                inRange && !cell.inMonth && !isEdge && "text-white/60",
                disabled && "cursor-not-allowed text-white/15",
              )}
            >
              {new Date(cell.ms).getUTCDate()}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function RangePicker({
  preset,
  label,
  range,
  onPreset,
  onCustom,
  triggerClassName,
  align = "right",
  leadingIcon = true,
  bounds = DATASET_BOUNDS,
}: {
  preset: RangePresetKey;
  label: string;
  range: DateRange;
  onPreset: (preset: RangePresetKey) => void;
  onCustom: (parts: CustomRangeParts) => void;
  /** Lets a host size the trigger to its own filter slot. */
  triggerClassName?: string;
  /** Which edge the popover hangs from. */
  align?: "left" | "right";
  leadingIcon?: boolean;
  /** Calendar bounds. Calls supplies real history bounds; fixture-backed tabs keep DATASET_BOUNDS. */
  bounds?: { min: string; max: string };
}) {
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"up" | "down">("down");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const ref = useDismiss(open, () => setOpen(false));

  const applied = useMemo(() => partsFromRange(range), [range]);

  /* Everything the popover shows is derived from the applied range. Only what
   * the user has touched since opening it lives in state, which means a preset
   * click flows into the calendar without an effect syncing anything. */
  const [pendingDays, setPendingDays] = useState<{ start: number; end: number | null } | null>(null);
  const [pendingTimes, setPendingTimes] = useState<{ start: string; end: string } | null>(null);
  const [monthOffset, setMonthOffset] = useState(0);
  const [hovered, setHovered] = useState<number | null>(null);

  const selection = pendingDays ?? {
    start: Date.parse(`${applied.startDay}T00:00:00Z`),
    end: Date.parse(`${applied.endDay}T00:00:00Z`),
  };
  const times = pendingTimes ?? { start: applied.startTime, end: applied.endTime };
  // Two months ending on the range's last day, plus however far the user paged.
  const month = shiftMonth(startOfMonthUTC(Date.parse(applied.endDay)), monthOffset - 1);

  /** Drops in-progress edits — used when a preset takes over. */
  const resetDraft = () => {
    setPendingDays(null);
    setPendingTimes(null);
    setMonthOffset(0);
  };

  const minMonth = startOfMonthUTC(Date.parse(`${bounds.min}T00:00:00Z`));
  const maxMonth = startOfMonthUTC(Date.parse(`${bounds.max}T00:00:00Z`));

  /** First click opens a new range, second click closes it. */
  const pickDay = (ms: number) => {
    setPendingDays((prev) => {
      const current = prev ?? selection;
      if (current.end !== null) return { start: ms, end: null };
      return current.start <= ms ? { start: current.start, end: ms } : { start: ms, end: current.start };
    });
  };

  const complete = selection.end !== null;

  const apply = () => {
    if (selection.end === null) return;
    onCustom({
      startDay: toDayInput(selection.start),
      startTime: times.start,
      endDay: toDayInput(selection.end),
      endTime: times.end,
    });
    resetDraft();
    setOpen(false);
  };

  const [startHour, startMinute] = times.start.split(":");
  const [endHour, endMinute] = times.end.split(":");

  return (
    <div ref={ref} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-label="Date range"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (!open) setDirection(pickDropDirection(triggerRef.current, 460));
          setOpen((v) => !v);
        }}
        className={cn(
          "flex h-9 min-w-56 cursor-pointer items-center justify-between rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm leading-5 text-white/70 transition-colors hover:bg-zinc-900",
          triggerClassName,
        )}
      >
        <span className="flex min-w-0 items-center">
          {leadingIcon ? <Calendar className="mr-3 h-3.5 w-3.5 shrink-0 text-white/60" /> : null}
          <span className="block truncate">{label}</span>
        </span>
        <ChevronDown className={cn("ml-1 h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="Select date range"
          className={cn(
            "absolute z-[70] w-[560px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg border border-zinc-700 bg-neutral-900 shadow-[0_24px_60px_-12px_rgba(0,0,0,0.85)]",
            dropClasses(direction),
            align === "right" ? "right-0" : "left-0",
          )}
        >
          {/* Quick presets — applied immediately, and mirrored in the calendar. */}
          <div className="flex flex-wrap gap-1 border-b border-zinc-800 p-2">
            {RANGE_PRESETS.map((option) => (
              <button
                key={option.key}
                type="button"
                onClick={() => {
                  resetDraft();
                  onPreset(option.key);
                }}
                className={cn(
                  "cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                  option.key === preset
                    ? "bg-teal-500/15 text-teal-300"
                    : "text-white/70 hover:bg-white/5 hover:text-white",
                )}
              >
                {option.label}
              </button>
            ))}
          </div>

          <div className="p-3" onMouseLeave={() => setHovered(null)}>
            <div className="mb-2 flex items-center justify-between">
              <button
                type="button"
                aria-label="Previous month"
                disabled={month <= minMonth}
                onClick={() => setMonthOffset((o) => o - 1)}
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white disabled:cursor-not-allowed disabled:opacity-30"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <div className="flex flex-1 justify-around text-sm font-medium text-white/90">
                <span>{`${MONTH_NAMES[new Date(month).getUTCMonth()]} ${new Date(month).getUTCFullYear()}`}</span>
                <span>
                  {`${MONTH_NAMES[new Date(shiftMonth(month, 1)).getUTCMonth()]} ${new Date(
                    shiftMonth(month, 1),
                  ).getUTCFullYear()}`}
                </span>
              </div>
              <button
                type="button"
                aria-label="Next month"
                disabled={shiftMonth(month, 1) >= maxMonth}
                onClick={() => setMonthOffset((o) => o + 1)}
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white disabled:cursor-not-allowed disabled:opacity-30"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <MonthGrid
                monthStart={month}
                selection={selection}
                hovered={hovered}
                onHover={setHovered}
                onPick={pickDay}
                bounds={bounds}
              />
              <MonthGrid
                monthStart={shiftMonth(month, 1)}
                selection={selection}
                hovered={hovered}
                onHover={setHovered}
                onPick={pickDay}
                bounds={bounds}
              />
            </div>

            <p className="mt-3 rounded-md bg-white/[0.03] px-3 py-2 text-center text-[11px] text-white/40">
              History available from {bounds.min} to {bounds.max} · all times UTC
            </p>
          </div>

          <div className="flex items-end justify-between gap-4 border-t border-zinc-800 p-3">
            <div className="flex items-end gap-4">
              <div>
                <p className="mb-1 text-[11px] text-white/40">Start Time (UTC)</p>
                <div className="flex items-center gap-1">
                  <TimeSelect
                    ariaLabel="Start hour"
                    value={startHour}
                    options={HOURS}
                    onChange={(h) => setPendingTimes({ ...times, start: `${h}:${startMinute}` })}
                  />
                  <span className="text-white/40">:</span>
                  <TimeSelect
                    ariaLabel="Start minute"
                    value={MINUTES.includes(startMinute) ? startMinute : "00"}
                    options={MINUTES}
                    onChange={(m) => setPendingTimes({ ...times, start: `${startHour}:${m}` })}
                  />
                </div>
              </div>
              <div>
                <p className="mb-1 text-[11px] text-white/40">End Time (UTC)</p>
                <div className="flex items-center gap-1">
                  <TimeSelect
                    ariaLabel="End hour"
                    value={endHour}
                    options={HOURS}
                    onChange={(h) => setPendingTimes({ ...times, end: `${h}:${endMinute}` })}
                  />
                  <span className="text-white/40">:</span>
                  <TimeSelect
                    ariaLabel="End minute"
                    value={MINUTES.includes(endMinute) ? endMinute : "59"}
                    options={MINUTES}
                    onChange={(m) => setPendingTimes({ ...times, end: `${endHour}:${m}` })}
                  />
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={apply}
              disabled={!complete}
              className="flex h-8 cursor-pointer items-center justify-center rounded-md bg-teal-500/20 px-5 text-xs font-medium text-teal-200 transition-colors hover:bg-teal-500/30 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Apply
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
