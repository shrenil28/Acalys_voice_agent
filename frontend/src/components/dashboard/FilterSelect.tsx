"use client";

/**
 * The dashboard's dark single-select.
 *
 * Long menus (the Voice Library's 18 providers, the insight builder's filter
 * fields) cap their height and grow chevron affordances at whichever edge still
 * has content past it, which is why this isn't the panels' `Dropdown`.
 */

import { useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { cn } from "@/lib/utils";
import { dropClasses, pickDropDirection, useDismiss } from "@/features/assistants/panel-primitives";

export type FilterOption = {
  id: string;
  label: string;
  /** Secondary line under the label, e.g. an assistant id in the multi-select. */
  description?: string;
};

/** How far one press of a scroll chevron moves the list. */
const SCROLL_STEP = 120;

export function FilterSelect({
  value,
  options,
  placeholder,
  onChange,
  className,
  triggerClassName,
  icon,
  heading,
  align = "left",
  clearable = true,
}: {
  /** `null` renders the placeholder — an unset filter. */
  value: string | null;
  options: readonly FilterOption[];
  placeholder: string;
  onChange: (value: string | null) => void;
  className?: string;
  triggerClassName?: string;
  /** Leading glyph inside the trigger, e.g. the range picker's calendar. */
  icon?: React.ReactNode;
  /** Non-interactive label above the options, e.g. "Call Information". */
  heading?: string;
  align?: "left" | "right";
  /** Re-picking the selected option clears the filter. */
  clearable?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [direction, setDirection] = useState<"up" | "down">("down");
  const [overflow, setOverflow] = useState({ up: false, down: false });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const ref = useDismiss(open, () => setOpen(false));

  const selected = options.find((o) => o.id === value) ?? null;

  /** Which edges still have list past them, so only the useful chevrons show. */
  const syncOverflow = () => {
    const el = listRef.current;
    if (!el) return;
    setOverflow({
      up: el.scrollTop > 2,
      down: el.scrollTop + el.clientHeight < el.scrollHeight - 2,
    });
  };

  useLayoutEffect(() => {
    if (open) syncOverflow();
  }, [open]);

  const scrollBy = (delta: number) => {
    listRef.current?.scrollBy({ top: delta, behavior: "smooth" });
  };

  return (
    <div ref={ref} className={cn("relative", className)}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={placeholder}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          if (!open) setDirection(pickDropDirection(triggerRef.current, 240));
          setOpen((v) => !v);
        }}
        className={cn(
          "flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm leading-5 transition-colors hover:bg-zinc-900",
          triggerClassName,
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          {icon}
          <span className={cn("block truncate", selected ? "text-white" : "text-white/50")}>
            {selected ? selected.label : placeholder}
          </span>
        </span>
        <ChevronDown
          className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")}
        />
      </button>

      {open ? (
        <div
          role="listbox"
          aria-label={placeholder}
          className={cn(
            // Sized to its longest option rather than the trigger, so entries
            // like "Indian american" aren't truncated in the list.
            "absolute z-[70] w-max min-w-full max-w-[280px] overflow-hidden rounded-md border border-zinc-700 bg-neutral-900 shadow-[0_16px_40px_-8px_rgba(0,0,0,0.8)]",
            dropClasses(direction),
            align === "right" ? "right-0" : "left-0",
          )}
        >
          {heading ? (
            <p className="px-3 pb-1 pt-2 text-sm text-white/40">{heading}</p>
          ) : null}

          {overflow.up ? (
            <button
              type="button"
              aria-label="Scroll up"
              onClick={() => scrollBy(-SCROLL_STEP)}
              className="flex h-6 w-full cursor-pointer items-center justify-center text-white/50 transition-colors hover:bg-white/5 hover:text-white"
            >
              <ChevronUp className="h-3.5 w-3.5" />
            </button>
          ) : null}

          <div
            ref={listRef}
            onScroll={syncOverflow}
            className="hide-scrollbar max-h-[168px] overflow-y-auto overscroll-contain py-1"
          >
            {options.map((option) => {
              const active = option.id === value;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onClick={() => {
                    onChange(active && clearable ? null : option.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors hover:bg-white/10",
                    active ? "text-white" : "text-white/90",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                  {active ? <Check className="h-4 w-4 shrink-0 text-teal-400" /> : null}
                </button>
              );
            })}
          </div>

          {overflow.down ? (
            <button
              type="button"
              aria-label="Scroll down"
              onClick={() => scrollBy(SCROLL_STEP)}
              className="flex h-6 w-full cursor-pointer items-center justify-center text-white/50 transition-colors hover:bg-white/5 hover:text-white"
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
