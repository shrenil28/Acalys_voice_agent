"use client";

/**
 * Shared building blocks for the assistant config side panels
 * (Transcriber Settings, Model Settings, Voice Settings).
 *
 * The panels are visually identical apart from their fields, so the shell,
 * toggles, sliders, and labelled-row layout live here rather than being
 * re-implemented per panel.
 */

import React, { useEffect, useRef, useState } from "react";
import { X, ChevronDown, ChevronUp, Check } from "lucide-react";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------ */

export function Toggle({
  on,
  onChange,
  label,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
      className={cn(
        "relative h-6 w-11 shrink-0 cursor-pointer rounded-full transition-colors",
        on ? "bg-teal-500" : "bg-zinc-700",
      )}
    >
      <span
        className={cn(
          "absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all",
          on ? "left-[22px]" : "left-0.5",
        )}
      />
    </button>
  );
}

export function Slider({
  value,
  min,
  max,
  step,
  onChange,
  minLabel,
  maxLabel,
  displayValue,
  ariaLabel,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  minLabel: string;
  maxLabel: string;
  displayValue: string;
  ariaLabel: string;
}) {
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div>
      <div className="flex items-center gap-3">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-label={ariaLabel}
          onChange={(e) => onChange(Number(e.target.value))}
          className="h-1 flex-1 cursor-pointer appearance-none rounded-full outline-none
            [&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:appearance-none
            [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white
            [&::-moz-range-thumb]:h-3.5 [&::-moz-range-thumb]:w-3.5 [&::-moz-range-thumb]:rounded-full
            [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-white"
          style={{ background: `linear-gradient(to right, #14b8a6 ${pct}%, #3f3f46 ${pct}%)` }}
        />
        <NumberStepper
          value={displayValue}
          onIncrease={() => onChange(Math.min(max, value + step))}
          onDecrease={() => onChange(Math.max(min, value - step))}
        />
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-white/40">
        <span>{minLabel}</span>
        <span>{maxLabel}</span>
      </div>
    </div>
  );
}

export function NumberStepper({
  value,
  onIncrease,
  onDecrease,
}: {
  value: string;
  onIncrease: () => void;
  onDecrease: () => void;
}) {
  return (
    <div className="flex h-7 w-[64px] shrink-0 items-center justify-between rounded-md border border-input bg-background px-2 text-xs text-foreground">
      <span>{value}</span>
      <span className="flex flex-col text-muted-foreground">
        <button type="button" aria-label="Increase" onClick={onIncrease} className="flex h-3 cursor-pointer items-center hover:text-foreground"><ChevronUp className="h-3 w-3" /></button>
        <button type="button" aria-label="Decrease" onClick={onDecrease} className="flex h-3 cursor-pointer items-center hover:text-foreground"><ChevronDown className="h-3 w-3" /></button>
      </span>
    </div>
  );
}

/** Full-width numeric input with the stepper arrows pinned to the right. */
export function NumberInput({
  value,
  onChange,
  min = 0,
  step = 1,
  ariaLabel,
}: {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  step?: number;
  ariaLabel: string;
}) {
  return (
    <div className="relative">
      <input
        type="number"
        value={value}
        min={min}
        step={step}
        aria-label={ariaLabel}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full rounded-md border border-input bg-background px-3 py-2 pr-9 text-sm text-foreground outline-none focus-visible:border-teal-500
          [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      <span className="absolute right-2.5 top-1/2 flex -translate-y-1/2 flex-col text-muted-foreground">
        <button type="button" aria-label={`Increase ${ariaLabel}`} onClick={() => onChange(value + step)} className="flex h-3 cursor-pointer items-center hover:text-foreground"><ChevronUp className="h-3 w-3" /></button>
        <button type="button" aria-label={`Decrease ${ariaLabel}`} onClick={() => onChange(Math.max(min, value - step))} className="flex h-3 cursor-pointer items-center hover:text-foreground"><ChevronDown className="h-3 w-3" /></button>
      </span>
    </div>
  );
}

/** Two-or-more option segmented control (Prompt Cache Retention). */
export function SegmentedControl({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: string;
  options: string[];
  onChange: (v: string) => void;
  ariaLabel: string;
}) {
  return (
    <div role="group" aria-label={ariaLabel} className="flex gap-1 rounded-md border border-zinc-700 bg-black p-1">
      {options.map((o) => (
        <button
          key={o}
          type="button"
          aria-pressed={o === value}
          onClick={() => onChange(o)}
          className={cn(
            "flex-1 cursor-pointer rounded px-3 py-1.5 text-sm transition-colors",
            o === value ? "bg-zinc-800 font-medium text-teal-400" : "text-white/60 hover:text-white",
          )}
        >
          {o}
        </button>
      ))}
    </div>
  );
}

/** Row with a boxed leading icon, title, helper text, and trailing control. */
export function Field({
  icon,
  title,
  description,
  trailing,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  description?: string;
  trailing?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex gap-3">
      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-zinc-800 text-white/70">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-white">{title}</div>
            {description ? <p className="mt-0.5 text-xs leading-[18px] text-white/50">{description}</p> : null}
          </div>
          {trailing}
        </div>
        {children ? <div className="mt-2.5">{children}</div> : null}
      </div>
    </div>
  );
}

/** Collapsible "Advanced" / "Additional Configuration" section. */
export function Collapsible({
  title,
  description,
  open,
  onToggle,
  children,
}: {
  title: string;
  description?: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    // No overflow-hidden here: it would clip any dropdown opened inside the
    // section. The header rounds its own corners instead.
    <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/30">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className={cn(
          "flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-white/[0.03]",
          open ? "rounded-t-xl" : "rounded-xl",
        )}
      >
        <span className="min-w-0">
          <span className="block text-sm font-medium text-white">{title}</span>
          {description ? <span className="mt-0.5 block text-xs text-white/50">{description}</span> : null}
        </span>
        {open ? (
          <ChevronUp className="h-4 w-4 shrink-0 text-white/50" />
        ) : (
          <ChevronDown className="h-4 w-4 shrink-0 text-white/50" />
        )}
      </button>
      {open ? <div className="px-4 pb-4">{children}</div> : null}
    </div>
  );
}

/**
 * Decides whether a popover should open downward or flip above its trigger.
 * Called at click time rather than from an effect, so there's no measure-then-
 * reposition flicker and no setState-in-effect.
 */
export function pickDropDirection(el: HTMLElement | null, estimatedHeight = 300): "up" | "down" {
  if (!el) return "down";
  const rect = el.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom;
  const spaceAbove = rect.top;
  return spaceBelow < estimatedHeight && spaceAbove > spaceBelow ? "up" : "down";
}

/** Positioning classes for a popover anchored to a `relative` wrapper. */
export function dropClasses(direction: "up" | "down") {
  return direction === "up" ? "bottom-full mb-1.5" : "top-full mt-1.5";
}

export type DropdownOption = {
  value: string;
  label: string;
  /** Secondary line, e.g. "390ms · 2.3% WER · $0.01/min". */
  description?: string;
  /** Optional leading glyph, e.g. the provider initial badge. */
  icon?: React.ReactNode;
};

/**
 * Styled replacement for a native <select>. A native select renders the OS
 * dropdown, which doesn't match the panel design at all, so every picker in
 * these panels uses this instead.
 */
export function Dropdown({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder = "Select",
  emptyText = "No options available.",
  triggerClassName,
}: {
  value: string;
  options: DropdownOption[];
  onChange: (v: string) => void;
  ariaLabel: string;
  placeholder?: string;
  emptyText?: string;
  triggerClassName?: string;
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
        aria-expanded={open}
        onClick={() => {
          if (!open) setDirection(pickDropDirection(triggerRef.current, 250));
          setOpen((v) => !v);
        }}
        className={cn(
          "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-700 bg-black px-3 py-2 text-left transition-colors hover:border-zinc-600",
          triggerClassName,
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          {selected?.icon}
          <span className="min-w-0">
            <span className={cn("block truncate text-sm", selected ? "text-white" : "text-white/40")}>
              {selected ? selected.label : placeholder}
            </span>
            {selected?.description ? (
              <span className="block truncate text-xs text-white/50">{selected.description}</span>
            ) : null}
          </span>
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div
          className={cn(
            "absolute left-0 right-0 z-[70] max-h-[240px] overflow-y-auto overscroll-contain rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-2xl",
            dropClasses(direction),
          )}
        >
          {options.length === 0 ? (
            <p className="px-3 py-4 text-center text-sm text-white/40">{emptyText}</p>
          ) : null}
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              onClick={() => {
                onChange(o.value);
                setOpen(false);
              }}
              className={cn(
                "flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-zinc-800",
                o.value === value && "bg-zinc-800/60",
              )}
            >
              {o.icon}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-white">{o.label}</span>
                {o.description ? (
                  <span className="block truncate text-xs text-white/50">{o.description}</span>
                ) : null}
              </span>
              {o.value === value ? <Check className="h-4 w-4 shrink-0 text-teal-400" /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Labelled Dropdown used inside the fallback cards. */
export function MiniSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: DropdownOption[];
  onChange: (v: string) => void;
}) {
  return (
    <div>
      <div className="mb-1 text-sm font-medium text-white">{label}</div>
      <Dropdown value={value} options={options} onChange={onChange} ariaLabel={label} />
    </div>
  );
}

/** Closes a popover on outside click / Escape. */
export function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);
  return ref;
}

export const PANEL_MIN_WIDTH = 380;
export const PANEL_MAX_WIDTH = 900;
export const PANEL_DEFAULT_WIDTH = 530;

/**
 * Width is module-level rather than per-panel state so dragging the Transcriber
 * panel wider keeps the Model panel the same width when you switch cards.
 */
let sharedPanelWidth = PANEL_DEFAULT_WIDTH;

/** The right-hand drawer chrome shared by every config panel. Drag its left edge to resize. */
export function PanelShell({
  icon,
  title,
  description,
  onClose,
  children,
  footer,
  defaultWidth,
  overlay,
}: {
  icon: React.ReactNode;
  title: string;
  description?: string;
  onClose: () => void;
  children: React.ReactNode;
  /**
   * Pinned action row below the scroll area, e.g. Cancel / Save. Given a
   * `close` callback so its buttons play the same exit animation as ✕.
   */
  footer?: React.ReactNode | ((close: () => void) => React.ReactNode);
  /** Overrides the shared width for panels that need more room. */
  defaultWidth?: number;
  /**
   * Floats the panel above the editor behind a scrim instead of sitting in the
   * layout flow and squeezing the content beside it.
   */
  overlay?: boolean;
}) {
  const [width, setWidth] = useState(defaultWidth ?? sharedPanelWidth);
  const [dragging, setDragging] = useState(false);
  // Overlay panels animate out before unmounting, so closing is deferred until
  // the slide-out finishes rather than firing onClose immediately.
  const [closing, setClosing] = useState(false);
  const requestClose = overlay ? () => setClosing(true) : onClose;

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;
    setDragging(true);

    // Dragging left grows the panel, so the delta is inverted.
    const onMove = (ev: PointerEvent) => {
      const next = Math.min(
        PANEL_MAX_WIDTH,
        Math.max(PANEL_MIN_WIDTH, startWidth + (startX - ev.clientX)),
      );
      sharedPanelWidth = next;
      setWidth(next);
    };
    const onUp = () => {
      setDragging(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  const panel = (
    <aside
      aria-label={title}
      style={{ width }}
      onAnimationEnd={(e) => {
        // Ignore animations bubbling up from anything inside the panel.
        if (e.target === e.currentTarget && closing) onClose();
      }}
      className={cn(
        "relative flex h-full flex-col border-l border-zinc-800 bg-neutral-950",
        overlay
          ? cn("fixed right-0 top-0 z-50 shadow-2xl", closing ? "panel-slide-out" : "panel-slide-in")
          : "shrink-0",
      )}
    >
      {/* Resize handle — sits over the left border, widens/tints while dragging. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${title.toLowerCase()}`}
        onPointerDown={startResize}
        onDoubleClick={() => {
          const reset = defaultWidth ?? PANEL_DEFAULT_WIDTH;
          sharedPanelWidth = reset;
          setWidth(reset);
        }}
        className="group absolute -left-1 top-0 z-30 h-full w-2 cursor-col-resize"
      >
        <span
          className={cn(
            "absolute left-1/2 h-full w-px -translate-x-1/2 transition-all",
            dragging ? "w-0.5 bg-teal-400 shadow-[0_0_8px_rgba(45,212,191,0.7)]" : "bg-transparent group-hover:w-0.5 group-hover:bg-teal-400/60",
          )}
        />
      </div>

      <div className="flex h-[52px] shrink-0 items-center justify-between border-b border-zinc-800 px-4">
        <span className="flex items-center gap-2 text-teal-400">
          {icon}
          <h2 className="text-sm font-semibold text-white">{title}</h2>
        </span>
        <button
          type="button"
          aria-label={`Close ${title.toLowerCase()}`}
          onClick={requestClose}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="hide-scrollbar flex-1 space-y-5 overflow-y-auto px-4 py-4">
        {description ? <p className="text-xs leading-[18px] text-white/60">{description}</p> : null}
        {children}
      </div>

      {footer ? (
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-zinc-800 px-4 py-3">
          {typeof footer === "function" ? footer(requestClose) : footer}
        </div>
      ) : null}
    </aside>
  );

  if (!overlay) return panel;

  return (
    <>
      <div
        aria-hidden
        onClick={requestClose}
        className={cn(
          "fixed inset-0 z-40 bg-black/60 backdrop-blur-[1px]",
          closing ? "scrim-fade-out" : "scrim-fade-in",
        )}
      />
      {panel}
    </>
  );
}

/** The small "ⓘ" affordance next to a section label. */
export function InfoDot({ hint }: { hint: string }) {
  return (
    <span title={hint} className="cursor-help text-white/40">
      ⓘ
    </span>
  );
}

/** Search + sort-menu + provider-filter header shared by both model pickers. */
export function PickerHeader({
  query,
  onQueryChange,
  placeholder,
  sortOptions,
  sortValue,
  onSortChange,
  providers,
  provider,
  onProviderChange,
}: {
  query: string;
  onQueryChange: (v: string) => void;
  placeholder: string;
  sortOptions: string[];
  sortValue: string;
  onSortChange: (v: string) => void;
  providers: readonly string[];
  provider: string;
  onProviderChange: (v: string) => void;
}) {
  const [sortOpen, setSortOpen] = useState(false);
  const [providerOpen, setProviderOpen] = useState(false);
  const sortRef = useDismiss(sortOpen, () => setSortOpen(false));
  const providerRef = useDismiss(providerOpen, () => setProviderOpen(false));

  return (
    <>
      <div className="flex items-center gap-2 p-2">
        <div className="flex h-9 flex-1 items-center gap-2 rounded-md border border-zinc-700 bg-black px-2.5">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-3.5 w-3.5 shrink-0 text-white/40">
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
          <input
            autoFocus
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={placeholder}
            aria-label={placeholder}
            className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
          />
        </div>
        <div ref={sortRef} className="relative">
          <button
            type="button"
            aria-label="Sort models"
            aria-expanded={sortOpen}
            onClick={() => setSortOpen((v) => !v)}
            className={cn(
              "flex h-9 w-9 cursor-pointer items-center justify-center rounded-md border border-zinc-700 bg-black transition-colors hover:text-white",
              sortOpen ? "text-white" : "text-white/60",
            )}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-3.5 w-3.5">
              <path d="M3 6h12M3 12h9M3 18h6M17 8l4 4-4 4" />
            </svg>
          </button>
          {sortOpen ? (
            <div className="absolute right-0 top-full z-[60] mt-1 w-[190px] overflow-hidden rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-2xl">
              {sortOptions.map((o) => (
                <button
                  key={o}
                  type="button"
                  onClick={() => {
                    onSortChange(o);
                    setSortOpen(false);
                  }}
                  className={cn(
                    "block w-full px-4 py-2 text-left text-sm transition-colors hover:bg-zinc-800",
                    o === sortValue ? "text-teal-400" : "text-white/80",
                  )}
                >
                  {o}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <div ref={providerRef} className="relative px-2 pb-2">
        <button
          type="button"
          onClick={() => setProviderOpen((v) => !v)}
          aria-expanded={providerOpen}
          className="flex h-7 cursor-pointer items-center gap-1 rounded-md bg-zinc-800 px-2 text-xs text-white/80 transition-colors hover:bg-zinc-700"
        >
          Provider: {provider}
          <ChevronDown className="h-3 w-3" />
        </button>
        {providerOpen ? (
          <div className="absolute left-2 top-full z-[60] mt-1 max-h-[280px] w-[230px] overflow-y-auto rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-2xl">
            {["All", ...providers].map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => {
                  onProviderChange(p);
                  setProviderOpen(false);
                }}
                className={cn(
                  "flex w-full items-center gap-2 py-2 pr-4 pl-3 text-left text-sm transition-colors hover:bg-zinc-800",
                  p === provider ? "text-white" : "text-white/80",
                )}
              >
                <span className="w-3 shrink-0">{p === provider ? "✓" : ""}</span>
                {p}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </>
  );
}
