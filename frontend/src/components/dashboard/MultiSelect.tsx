"use client";

/**
 * Searchable multi-select with a "(Select All)" row.
 *
 * Used by the insight builder's Group By and the API key dialog's Allowed
 * Assistants. Options can carry a `description` — the assistant picker shows
 * each id under its name — which is why this isn't the shared `FilterSelect`.
 */

import { useState } from "react";
import { Check, ChevronsUpDown, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { useDismiss } from "@/features/assistants/panel-primitives";
import type { FilterOption } from "./FilterSelect";

function Checkbox({ checked }: { checked: boolean }) {
  return (
    <span
      className={cn(
        "flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors",
        checked ? "border-teal-500 bg-teal-600 text-white" : "border-zinc-700",
      )}
    >
      {checked ? <Check className="h-3 w-3" /> : null}
    </span>
  );
}

export function MultiSelect({
  value,
  options,
  onChange,
  placeholder = "Select options",
  ariaLabel = "Select options",
}: {
  value: string[];
  options: FilterOption[];
  onChange: (value: string[]) => void;
  placeholder?: string;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const q = query.trim().toLowerCase();
  const matches = q
    ? options.filter(
        (o) =>
          o.label.toLowerCase().includes(q) ||
          (o.description ?? "").toLowerCase().includes(q),
      )
    : options;
  const allSelected = options.length > 0 && value.length === options.length;

  const toggle = (id: string) =>
    onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id]);

  const label =
    value.length === 0
      ? placeholder
      : value.map((id) => options.find((o) => o.id === id)?.label ?? id).join(", ");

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
        <span className={cn("block truncate", value.length ? "text-white" : "text-white/40")}>
          {label}
        </span>
        <ChevronsUpDown className="h-4 w-4 shrink-0 text-white/40" />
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

          <div className="hide-scrollbar max-h-[260px] overflow-y-auto overscroll-contain py-1">
            {q === "" ? (
              <button
                type="button"
                onClick={() => onChange(allSelected ? [] : options.map((o) => o.id))}
                className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-white/10"
              >
                <Checkbox checked={allSelected} />
                (Select All)
              </button>
            ) : null}

            {matches.length === 0 ? (
              <p className="px-3 py-4 text-center text-sm text-white/40">No matches.</p>
            ) : null}

            {matches.map((option) => (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={value.includes(option.id)}
                onClick={() => toggle(option.id)}
                className="flex w-full cursor-pointer items-start gap-2.5 px-3 py-2 text-left transition-colors hover:bg-white/10"
              >
                <span className="mt-0.5">
                  <Checkbox checked={value.includes(option.id)} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-white">{option.label}</span>
                  {option.description ? (
                    <span className="block truncate font-mono text-xs text-white/35">
                      {option.description}
                    </span>
                  ) : null}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
