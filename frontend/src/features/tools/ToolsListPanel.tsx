"use client";

import { useState } from "react";
import { ArrowUpRight, Plus, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { CreateToolMenu } from "./CreateToolMenu";
import { toolTypeDef } from "./tool-types";
import type { ToolTypeDef } from "./tool-types";
import type { AcalysTool } from "@/types/acalys-tool";
import { acalysDocsUrl } from "@/lib/product-links";

const MIN_WIDTH = 280;
const MAX_WIDTH = 520;
const DEFAULT_WIDTH = 340;

type ToolsListPanelProps = {
  tools: AcalysTool[];
  query: string;
  selectedId: string | null;
  onQueryChange: (query: string) => void;
  onSelect: (id: string) => void;
  onCreate: (type: ToolTypeDef) => void;
};

export function ToolsListPanel({
  tools,
  query,
  selectedId,
  onQueryChange,
  onSelect,
  onCreate,
}: ToolsListPanelProps) {
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [dragging, setDragging] = useState(false);
  // Holding the button element (not a ref) keeps the menu's anchor out of render.
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);

  const q = query.trim().toLowerCase();
  const matches = q
    ? tools.filter(
        (t) => t.name.toLowerCase().includes(q) || t.apiType.toLowerCase().includes(q),
      )
    : tools;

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
            <h2 className="text-sm font-semibold leading-5 text-white">Tools</h2>
            <span className="block font-mono text-[11px] leading-[11px] text-white/30">
              {tools.length}
            </span>
          </div>
          <a
            href={acalysDocsUrl("/tools")}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs leading-4 text-white/40 transition-colors hover:bg-white/10 hover:text-white/60"
          >
            Docs
            <ArrowUpRight className="h-3 w-3 opacity-50" />
          </a>
        </div>
      </div>

      <div className="relative shrink-0 border-b border-zinc-800 p-3">
        <div className="flex flex-col gap-2">
          <button
            type="button"
            onClick={(e) => setMenuAnchor((prev) => (prev ? null : e.currentTarget))}
            aria-expanded={menuAnchor !== null}
            className="flex h-8 w-full cursor-pointer items-center justify-center whitespace-nowrap rounded-md border border-zinc-800 bg-neutral-900 px-3 text-xs font-medium text-white shadow-sm transition-colors hover:bg-zinc-800 hover:text-zinc-50"
          >
            <span className="mr-2 block">
              <Plus className="h-4 w-4" />
            </span>
            Create Tool
          </button>

          {menuAnchor ? (
            <CreateToolMenu
              anchor={menuAnchor}
              onClose={() => setMenuAnchor(null)}
              onPick={(type) => {
                setMenuAnchor(null);
                onCreate(type);
              }}
            />
          ) : null}

          <div className="flex items-center">
            <div className="relative grow">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
              <input
                type="text"
                value={query}
                onChange={(e) => onQueryChange(e.target.value)}
                placeholder="Search Tools"
                aria-label="Search Tools"
                className="flex h-8 w-full rounded-md border border-zinc-800 bg-zinc-900 py-1 pl-9 pr-8 text-sm leading-5 text-white outline-none transition-colors placeholder:text-white/40 focus:border-teal-500/60"
              />
            </div>
          </div>
        </div>
      </div>

      <div className="hide-scrollbar grow overflow-y-auto p-3">
        {matches.length === 0 ? (
          <div className="flex h-full w-full items-center justify-center">
            <p className="py-8 text-center text-sm leading-5 text-zinc-400">
              {tools.length === 0 ? "No tools found" : "No tools match your search"}
            </p>
          </div>
        ) : (
          <ul role="list">
            {matches.map((tool) => {
              const type = toolTypeDef(tool.apiType);
              const Icon = type.icon;
              return (
              <li key={tool.id}>
                <button
                  type="button"
                  onClick={() => onSelect(tool.id)}
                  className={cn(
                    "relative flex w-full cursor-pointer items-center gap-3 rounded-lg border border-transparent px-3 py-2 text-left transition-colors",
                    selectedId === tool.id ? "border-zinc-700 bg-zinc-800" : "hover:bg-zinc-800",
                  )}
                >
                  <span
                    className={cn(
                      "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border text-white",
                      type.badge,
                    )}
                  >
                    <Icon className="h-4 w-4" />
                  </span>

                  <span className="flex min-w-0 grow flex-col gap-0.5 pr-7">
                    <span className="block truncate text-[13px] font-medium leading-[16.25px] text-white">
                      {tool.name}
                    </span>
                    <span className="block truncate text-[11px] leading-[16.5px] text-white/40">
                      {tool.apiType}
                    </span>
                  </span>

                  <span className="absolute right-1.5 top-1.5 flex shrink-0 items-center">
                    <span
                      aria-label={`Version ${tool.version}`}
                      className="flex shrink-0 items-center justify-center rounded-md border border-teal-500/40 px-1 py-0.5 font-mono text-[10px] font-medium leading-[10px] text-teal-500"
                    >
                      <span className="block h-2.5 min-w-3 text-center">{tool.version}</span>
                    </span>
                  </span>
                </button>
              </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Drag handle sitting over the right border. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize tools list"
        onPointerDown={startResize}
        className="group absolute inset-y-0 right-0 z-20 w-3 cursor-col-resize"
      >
        <span
          className={cn(
            "ml-auto block h-full w-px transition-colors",
            dragging ? "bg-teal-400" : "bg-zinc-800 group-hover:bg-teal-400/60",
          )}
        />
      </div>
    </div>
  );
}
