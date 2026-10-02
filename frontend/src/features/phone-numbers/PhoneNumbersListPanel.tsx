"use client";

import { useState, type ReactNode } from "react";
import { ArrowUpRight, Plus, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { PhoneNumbersIcon } from "@/components/dashboard/icons";
import { phoneProviderDef } from "./phone-number-providers";
import type { AcalysPhoneNumber } from "@/types/acalys-phone-number";
import { acalysDocsUrl } from "@/lib/product-links";
import { LIFECYCLE_DOT, LIFECYCLE_LABELS } from "./phone-number-lifecycle";

const MIN_WIDTH = 280;
const MAX_WIDTH = 520;
const DEFAULT_WIDTH = 340;

type PhoneNumbersListPanelProps = {
  numbers: AcalysPhoneNumber[];
  query: string;
  selectedId: string | null;
  onQueryChange: (query: string) => void;
  onSelect: (id: string) => void;
  onCreate: () => void;
  canCreate?: boolean;
  /** Rendered below the list, inside its scroll area (the numbers still being released). */
  footer?: ReactNode;
};

export function PhoneNumbersListPanel({
  numbers,
  query,
  selectedId,
  onQueryChange,
  onSelect,
  onCreate,
  canCreate = true,
  footer = null,
}: PhoneNumbersListPanelProps) {
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [dragging, setDragging] = useState(false);

  const q = query.trim().toLowerCase();
  const matches = q
    ? numbers.filter(
        (n) =>
          n.number.toLowerCase().includes(q) ||
          n.label.toLowerCase().includes(q) ||
          phoneProviderDef(n.provider).shortLabel.toLowerCase().includes(q),
      )
    : numbers;

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;
    setDragging(true);

    const onMove = (ev: PointerEvent) =>
      setWidth(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth + ev.clientX - startX)));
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

  return (
    <div
      style={{ width }}
      className="relative flex h-full shrink-0 flex-col overflow-hidden bg-neutral-900"
    >
      <div className="shrink-0 border-b border-zinc-800">
        <div className="flex h-[52px] items-center justify-between px-3">
          <div className="flex items-baseline gap-1.5">
            <h2 className="text-sm font-semibold leading-5 text-white">Phone Numbers</h2>
            <span className="block font-mono text-[11px] leading-[11px] text-white/30">
              {numbers.length}
            </span>
          </div>
          <a
            href={acalysDocsUrl("/phone-numbers")}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs leading-4 text-white/40 transition-colors hover:bg-white/10 hover:text-white/60"
          >
            Docs
            <ArrowUpRight className="h-3 w-3 opacity-50" />
          </a>
        </div>
      </div>

      <div className="shrink-0 border-b border-zinc-800 p-3">
        <div className="flex flex-col gap-2">
          <button
            type="button"
            disabled={!canCreate}
            onClick={onCreate}
            className="flex h-8 w-full cursor-pointer items-center justify-center whitespace-nowrap rounded-md border border-zinc-800 bg-neutral-900 px-3 text-xs font-medium text-white shadow-sm transition-colors hover:bg-zinc-800 hover:text-zinc-50"
          >
            <span className="mr-2 block">
              <Plus className="h-4 w-4" />
            </span>
            Create Phone Number
          </button>

          <div className="relative">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder="Search Phone Numbers"
              aria-label="Search Phone Numbers"
              className="flex h-8 w-full rounded-md border border-zinc-800 bg-zinc-900 py-1 pl-9 pr-8 text-sm leading-5 text-white outline-none transition-colors placeholder:text-white/40 focus:border-teal-500/60"
            />
          </div>
        </div>
      </div>

      <div className="hide-scrollbar grow overflow-y-auto p-3">
        {matches.length === 0 ? (
          <div className={cn("flex w-full items-center justify-center", !footer && "h-full")}>
            <p className="py-8 text-center text-sm leading-5 text-zinc-400">
              {numbers.length === 0
                ? "No phone numbers found"
                : "No phone numbers match your search"}
            </p>
          </div>
        ) : (
          <ul role="list">
            {matches.map((number) => {
              const def = phoneProviderDef(number.provider);
              const state = LIFECYCLE_LABELS[number.lifecycle] ?? LIFECYCLE_LABELS.connecting;
              return (
                <li key={number.id}>
                  <button
                    type="button"
                    onClick={() => onSelect(number.id)}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-3 rounded-lg border border-transparent px-3 py-2 text-left transition-colors",
                      selectedId === number.id
                        ? "border-zinc-700 bg-zinc-800"
                        : "hover:bg-zinc-800",
                    )}
                  >
                    <span
                      className={cn(
                        "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border",
                        def.badge,
                      )}
                    >
                      <PhoneNumbersIcon className="h-4 w-4" />
                    </span>

                    <span className="flex min-w-0 grow flex-col gap-0.5">
                      <span className="block truncate text-[13px] font-medium leading-[16.25px] text-white">
                        {number.label || number.number}
                      </span>
                      <span className="block truncate text-[11px] leading-[16.5px] text-white/40">
                        {number.label ? `${def.shortLabel} · ${number.number}` : def.shortLabel}
                      </span>
                    </span>

                    <span
                      title={state.label}
                      className={cn("h-1.5 w-1.5 shrink-0 rounded-full", LIFECYCLE_DOT[state.tone])}
                    >
                      <span className="sr-only">{state.label}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {footer}
      </div>

      {/* Drag handle sitting over the right border. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize phone numbers list"
        onPointerDown={startResize}
        className="group absolute inset-y-0 right-0 z-20 w-3 cursor-col-resize"
      >
        <span
          className={cn(
            "ml-auto block h-full w-px transition-colors",
            dragging ? "bg-white/35" : "bg-zinc-800 group-hover:bg-white/20",
          )}
        />
      </div>
    </div>
  );
}
