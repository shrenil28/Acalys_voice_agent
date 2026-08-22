"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  TOOL_TYPE_GROUPS,
  isSubmenu,
  type ToolTypeDef,
  type ToolTypeSubmenu,
} from "./tool-types";

const SUBMENU_WIDTH = 260;

/**
 * The grouped tool picker that drops out of the Create Tool button.
 *
 * It renders in a portal because the tools panel clips its overflow, and the
 * menu has to overlay the panel — its submenus spill out over the detail pane
 * entirely.
 */
export function CreateToolMenu({
  anchor,
  onPick,
  onClose,
}: {
  anchor: HTMLElement;
  onPick: (type: ToolTypeDef) => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [submenu, setSubmenu] = useState<{ label: string; top: number } | null>(null);

  const rect = anchor.getBoundingClientRect();
  // Leave room below the button and above the viewport edge.
  const top = rect.bottom + 6;
  const maxHeight = Math.max(240, window.innerHeight - top - 16);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || anchor.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();

    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [anchor, onClose]);

  const openSubmenu = submenu
    ? TOOL_TYPE_GROUPS.flatMap((g) => g.items)
        .filter(isSubmenu)
        .find((s) => s.label === submenu.label)
    : undefined;

  return createPortal(
    <div ref={menuRef}>
      <div
        role="menu"
        style={{ left: rect.left, top, width: rect.width, maxHeight }}
        className="hide-scrollbar fixed z-[100] overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-800 py-2 shadow-[0_16px_40px_-8px_rgba(0,0,0,0.8)] ring-1 ring-black/40"
      >
        {TOOL_TYPE_GROUPS.map((group) => (
          <div key={group.label} className="pb-1">
            <p className="px-3 py-1.5 text-[11px] font-semibold tracking-wide text-white/50">
              {group.label}
            </p>
            {group.items.map((item) =>
              isSubmenu(item) ? (
                <SubmenuRow
                  key={item.label}
                  item={item}
                  open={submenu?.label === item.label}
                  onHover={(rowTop) => setSubmenu({ label: item.label, top: rowTop })}
                />
              ) : (
                <button
                  key={item.apiType}
                  type="button"
                  role="menuitem"
                  onMouseEnter={() => setSubmenu(null)}
                  onClick={() => onPick(item)}
                  className="flex w-full cursor-pointer items-center gap-3 px-3 py-1.5 text-left transition-colors hover:bg-zinc-700"
                >
                  <TypeBadge item={item} />
                  <span className="truncate text-sm text-white">{item.label}</span>
                </button>
              ),
            )}
          </div>
        ))}
      </div>

      {openSubmenu ? (
        <div
          role="menu"
          style={{
            left: rect.left + rect.width + 6,
            top: submenu?.top,
            width: SUBMENU_WIDTH,
          }}
          className="fixed z-[110] rounded-lg border border-zinc-700 bg-zinc-800 py-2 shadow-[0_16px_40px_-8px_rgba(0,0,0,0.8)] ring-1 ring-black/40"
        >
          {openSubmenu.items.map((child) => (
            <button
              key={child.apiType}
              type="button"
              role="menuitem"
              onClick={() => onPick(child)}
              className="flex w-full cursor-pointer items-center gap-3 px-3 py-1.5 text-left transition-colors hover:bg-zinc-700"
            >
              <TypeBadge item={child} />
              <span className="truncate text-sm text-white">{child.label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>,
    document.body,
  );
}

function SubmenuRow({
  item,
  open,
  onHover,
}: {
  item: ToolTypeSubmenu;
  open: boolean;
  onHover: (top: number) => void;
}) {
  const Icon = item.icon;
  const announce = (el: HTMLElement) => onHover(el.getBoundingClientRect().top - 8);

  return (
    <button
      type="button"
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={open}
      onMouseEnter={(e) => announce(e.currentTarget)}
      onClick={(e) => announce(e.currentTarget)}
      className={cn(
        "flex w-full cursor-pointer items-center gap-3 px-3 py-1.5 text-left transition-colors hover:bg-zinc-700",
        open && "bg-zinc-700",
      )}
    >
      <span
        className={cn(
          "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border text-white",
          item.badge,
        )}
      >
        <Icon className="h-4 w-4" />
      </span>
      <span className="flex-1 truncate text-sm text-white">{item.label}</span>
      <ChevronRight className="h-4 w-4 shrink-0 text-white/40" />
    </button>
  );
}

function TypeBadge({ item }: { item: ToolTypeDef }) {
  const Icon = item.icon;
  return (
    <span
      className={cn(
        "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border text-white",
        item.badge,
      )}
    >
      <Icon className="h-4 w-4" />
    </span>
  );
}
