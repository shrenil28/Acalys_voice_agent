"use client";

/**
 * Single-select with a search box and a trailing "+ Create …" action.
 *
 * The campaign wizard's three pickers all work this way: the list may be
 * empty, and the create row is the way out of that.
 */

import { useState } from "react";
import { Check, ChevronDown, Plus, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { useDismiss } from "@/features/assistants/panel-primitives";
import type { FilterOption } from "./FilterSelect";

export function CreatableSelect({
  value,
  options,
  placeholder,
  createLabel,
  ariaLabel,
  onChange,
  onCreate,
}: {
  value: string;
  options: FilterOption[];
  placeholder: string;
  createLabel: string;
  ariaLabel: string;
  onChange: (value: string) => void;
  onCreate: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const q = query.trim().toLowerCase();
  const matches = q ? options.filter((o) => o.label.toLowerCase().includes(q)) : options;
  const selected = options.find((o) => o.id === value) ?? null;

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((v) => !v)}
        className="flex h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm transition-colors hover:border-zinc-700"
      >
        <span className={cn("block truncate", selected ? "text-white" : "text-white/50")}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown
          className={cn("h-4 w-4 shrink-0 text-white/50 transition-transform", open && "rotate-180")}
        />
      </button>

      {open ? (
        <div
          role="listbox"
          aria-label={`${ariaLabel} options`}
          className="absolute left-0 right-0 top-[calc(100%+4px)] z-[70] overflow-hidden rounded-md border border-zinc-700 bg-neutral-900 shadow-[0_16px_40px_-8px_rgba(0,0,0,0.8)]"
        >
          <div className="relative border-b border-zinc-800">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/40" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search..."
              aria-label={`Search ${ariaLabel}`}
              className="h-10 w-full bg-transparent pl-9 pr-3 text-sm text-white outline-none placeholder:text-white/40"
            />
          </div>

          <div className="hide-scrollbar max-h-[220px] overflow-y-auto overscroll-contain">
            {matches.map((option) => (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={option.id === value}
                onClick={() => {
                  onChange(option.id);
                  setOpen(false);
                }}
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-white/10"
              >
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                {option.id === value ? <Check className="h-4 w-4 shrink-0 text-teal-400" /> : null}
              </button>
            ))}

            <button
              type="button"
              onClick={() => {
                onCreate();
                setOpen(false);
              }}
              className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-2 text-left text-sm text-white/85 transition-colors hover:bg-white/10 hover:text-white"
            >
              <Plus className="h-3.5 w-3.5" />
              {createLabel}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
