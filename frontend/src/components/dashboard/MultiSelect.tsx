"use client";

/**
 * Searchable multi-select with a "(Select All)" row.
 *
 * Used by the insight builder's Group By and the API key dialog's Allowed
 * Assistants. Options can carry a `description` — the assistant picker shows
 * each id under its name — which is why this isn't the shared `FilterSelect`.
 */

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronsUpDown, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import type { FilterOption } from "./FilterSelect";

/** The tallest the panel is allowed to get, before the room below is taken into account. */
const PANEL_MAX_HEIGHT = 310;
/** Breathing room between the trigger and the panel. */
const PANEL_GAP = 4;
/** Keeps the panel off the very bottom edge of the window. */
const VIEWPORT_MARGIN = 8;
/**
 * The panel never shrinks below this.
 *
 * The room left below the trigger can be small or negative when the control sits near the
 * bottom of the window. Using it directly produced a zero or negative height -- a panel that
 * opens and shows nothing.
 */
const PANEL_MIN_HEIGHT = 160;

/** Where the panel sits, in viewport coordinates, and how tall it may be there. */
type PanelAnchor = { top: number; left: number; width: number; maxHeight: number };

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
  const wrapRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<PanelAnchor | null>(null);

  /**
   * Anchor the panel to the trigger in viewport coordinates.
   *
   * The panel was absolutely positioned inside the control, which put it inside the dialog's
   * `overflow-hidden` panel and its scrolling body. Both clip, and no z-index escapes a
   * clipping ancestor -- so the option list ran past the bottom of the dialog box and could
   * only be reached by scrolling the dialog. It is rendered into `document.body` instead, and
   * capped to the room actually left below the trigger, so the list is fully visible where it
   * opens rather than continuing past the edge.
   */
  useEffect(() => {
    if (!open) return;
    const measure = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const roomBelow = window.innerHeight - rect.bottom - PANEL_GAP - VIEWPORT_MARGIN;
      // The window itself is the hard limit. Raising a cramped panel to the minimum is right
      // until the window is shorter than that minimum, where it would push the panel past the
      // bottom edge and hide the options it was widened to show.
      const availableViewport = Math.max(0, window.innerHeight - 2 * VIEWPORT_MARGIN);
      const maxHeight = Math.min(
        PANEL_MAX_HEIGHT,
        availableViewport,
        Math.max(roomBelow, Math.min(PANEL_MIN_HEIGHT, availableViewport)),
      );
      // Opens downward from the trigger, as it should. Only when the window cannot fit that
      // is it pulled up far enough to stay on screen -- otherwise the list would run off the
      // bottom edge and the options past it could not be reached.
      const top = Math.max(
        VIEWPORT_MARGIN,
        Math.min(rect.bottom + PANEL_GAP, window.innerHeight - VIEWPORT_MARGIN - maxHeight),
      );
      setAnchor({ top, left: rect.left, width: rect.width, maxHeight });
    };
    measure();
    window.addEventListener("resize", measure);
    // Capture phase: the dialog body is the scrolling element, and its scroll events do not
    // bubble to window. Without this the panel would stay behind when the dialog scrolls.
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open]);

  /**
   * Dismissal has to know about both halves.
   *
   * The panel is no longer a DOM descendant of the control, so the shared "outside the
   * wrapper" test would treat every click on an option as an outside click and close the menu
   * before the selection registered.
   */
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (wrapRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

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
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        ref={triggerRef}
        onClick={() => setOpen((v) => !v)}
        className="flex h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm transition-colors hover:border-zinc-700"
      >
        <span className={cn("block truncate", value.length ? "text-white" : "text-white/40")}>
          {label}
        </span>
        <ChevronsUpDown className="h-4 w-4 shrink-0 text-white/40" />
      </button>

      {open && anchor ? createPortal(
        <div
          ref={panelRef}
          role="listbox"
          aria-label={`${ariaLabel} options`}
          style={{ top: anchor.top, left: anchor.left, width: anchor.width, maxHeight: anchor.maxHeight }}
          className="fixed z-[200] flex flex-col overflow-hidden rounded-md border border-zinc-700 bg-neutral-900 shadow-[0_16px_40px_-8px_rgba(0,0,0,0.8)]"
        >
          <div className="relative shrink-0 border-b border-zinc-800">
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

          <div className="hide-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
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
        </div>,
        document.body,
      ) : null}
    </div>
  );
}
