"use client";

/**
 * The Metrics top-bar controls: date range, bucket size, and assistant scope.
 * Each one writes straight into `useMetrics`, so every chart on the page
 * re-derives from the same three values.
 */

import { useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { dropClasses, pickDropDirection, useDismiss } from "../assistants/panel-primitives";
import { RangePicker } from "@/components/dashboard/RangePicker";
import { GRANULARITY_LABEL, type Granularity } from "@/types/acalys-metrics";
import type { MetricsController } from "@/features/metrics/use-metrics";

type SelectOption = {
  value: string;
  label: string;
  /** Shown greyed out — e.g. hourly buckets across a 90-day range. */
  disabled?: boolean;
};

/**
 * The filter-bar select. Visually distinct from the panel `Dropdown`
 * (shorter, bordered, transparent variants), so it lives here rather than
 * bending that component with variants.
 */
function FilterSelect({
  value,
  options,
  onChange,
  ariaLabel,
  leading,
  className,
  menuClassName,
  displayLabel,
}: {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  leading?: ReactNode;
  className?: string;
  menuClassName?: string;
  /** Overrides the selected option's label, e.g. a formatted date range. */
  displayLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"up" | "down">("down");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const ref = useDismiss(open, () => setOpen(false));
  const selected = options.find((o) => o.value === value);

  return (
    <div ref={ref} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          if (!open) setDirection(pickDropDirection(triggerRef.current, 260));
          setOpen((v) => !v);
        }}
        className={cn(
          "flex h-9 cursor-pointer items-center justify-between rounded-md border border-zinc-800 text-sm leading-5 text-white/70 transition-colors hover:bg-zinc-900",
          className,
        )}
      >
        <span className="flex min-w-0 items-center">
          {leading}
          <span className="block truncate">{displayLabel ?? selected?.label ?? ariaLabel}</span>
        </span>
        <ChevronDown className={cn("ml-1 h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div
          role="listbox"
          className={cn(
            "absolute right-0 z-[70] min-w-full overflow-hidden rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-[0_16px_40px_-8px_rgba(0,0,0,0.8)]",
            dropClasses(direction),
            menuClassName,
          )}
        >
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === value}
              disabled={option.disabled}
              onClick={() => {
                onChange(option.value);
                setOpen(false);
              }}
              className={cn(
                "flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-white transition-colors",
                option.disabled ? "cursor-not-allowed text-white/25" : "cursor-pointer hover:bg-zinc-800",
                option.value === value && "bg-zinc-800/60",
              )}
            >
              <span className="min-w-0 flex-1 truncate">{option.label}</span>
              {option.value === value ? <Check className="h-4 w-4 shrink-0 text-teal-400" /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function MetricsFilterBar({ metrics }: { metrics: MetricsController }) {
  const {
    preset,
    setPreset,
    rangeLabel,
    granularity,
    setGranularity,
    granularities,
    assistantId,
    setAssistantId,
    assistants,
  } = metrics;

  return (
    <div className="flex shrink-0 items-center gap-x-1.5 pr-4">
      <Link
        href="/"
        aria-label="Open Composer"
        className="flex h-8 w-8 items-center justify-center rounded-md border border-zinc-800/50 bg-neutral-900 p-0 text-center text-sm font-medium leading-5 text-nowrap shadow-[rgba(0,0,0,0.05)_0px_1px_2px_0px] transition-colors hover:bg-zinc-800 hover:text-zinc-50 md:w-auto md:pl-2 md:pr-3"
      >
        <span className="mx-0 flex text-nowrap md:-mx-1">
          <span className="relative flex h-7 w-7 shrink-0 items-center justify-center text-nowrap">
            <span
              aria-hidden
              className="absolute h-[18px] w-[18px] rounded-full bg-[radial-gradient(circle,rgba(83,185,171,0.6)_0%,rgba(83,185,171,0.3)_45%,rgba(0,0,0,0)_75%)] opacity-70 blur-sm"
            />
            <span className="relative z-10 flex h-5 w-5 items-center justify-center rounded-full bg-teal-500/10">
              <ComposerIcon className="h-3.5 w-3.5 rotate-45 text-teal-500" />
            </span>
          </span>
        </span>
        <span className="ml-0 hidden text-nowrap md:ml-2 md:block">Composer</span>
      </Link>

      <div className="mr-4 flex items-center">
        <RangePicker
          preset={preset}
          label={rangeLabel}
          range={metrics.range}
          onPreset={setPreset}
          onCustom={metrics.applyCustomRange}
        />

        <span className="ml-3 text-sm leading-5 text-nowrap text-white/60">grouped by</span>

        <FilterSelect
          ariaLabel="Group by"
          value={granularity}
          options={(Object.keys(GRANULARITY_LABEL) as Granularity[]).map((key) => ({
            value: key,
            label: GRANULARITY_LABEL[key],
            disabled: !granularities.includes(key),
          }))}
          onChange={(value) => setGranularity(value as Granularity)}
          className="ml-3 min-w-[110px] bg-neutral-900 px-4"
        />

        <FilterSelect
          ariaLabel="Assistant"
          value={assistantId}
          options={[
            { value: "all", label: "All Assistants" },
            ...assistants.map((a) => ({ value: a.id, label: a.name })),
          ]}
          onChange={setAssistantId}
          className="ml-4 min-w-[110px] max-w-[190px] px-4"
          menuClassName="min-w-[240px]"
        />
      </div>
    </div>
  );
}
