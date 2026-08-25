"use client";

import { useEffect, useMemo, useState } from "react";
import { Plus, Search, Check, ChevronDown, ChevronsUpDown, Copy, Trash2, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { useDismiss } from "../panel-primitives";

/**
 * A Tool as this tab renders it, mapped from the API's Tool resource.
 *
 * This used to be a hardcoded catalogue, so the tools on offer were not the organization's
 * tools and attaching one changed nothing the server would ever see.
 */
export type AssistantTool = {
  id: string;
  name: string;
  type: string;
  description: string;
};

/**
 * One entry in the "Assign Tool Version" menu.
 *
 * `id` is either the reserved latest marker or a REAL published version id: a pinned binding
 * must name a version the server knows, so an invented label would be rejected on save.
 */
export type ToolVersionOption = {
  id: string;
  badge: string;
  title: string;
  subtitle: string;
  label: string;
};

/** Reserved id for "follow the tool", stored as a `latest` binding rather than a version. */
export const LATEST_VERSION_ID = "current";

const VERSION_INFO =
  "Lock the assistant to a specific published version of this tool, or follow the latest version automatically.";

/** `cb1d4d1e...5740` — the shortened form used in the picker rows. */
function shortId(id: string) {
  return `${id.slice(0, 8)}...${id.slice(-4)}`;
}

/* ------------------------------------------------------------------ */

function ToolGlyph({ size = 32 }: { size?: number }) {
  return (
    <span
      style={{ width: size, height: size }}
      className="flex shrink-0 items-center justify-center rounded-lg bg-amber-500 font-serif text-sm italic text-black"
    >
      ƒ
    </span>
  );
}

function Checkbox({ on }: { on: boolean }) {
  return (
    <span
      className={cn(
        "flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] border transition-colors",
        on ? "border-teal-500 bg-teal-500" : "border-zinc-600",
      )}
    >
      {on ? <Check className="h-3 w-3 text-black" /> : null}
    </span>
  );
}

/** Dotted-underline info affordance with a hover/focus tooltip. */
function InfoDot({ hint }: { hint: string }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="relative inline-flex">
      <button
        type="button"
        aria-label={hint}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="cursor-help text-white/40 transition-colors hover:text-white/70"
      >
        ⓘ
      </button>
      {open ? (
        <span
          role="tooltip"
          className="pointer-events-none absolute bottom-full left-1/2 z-50 mb-2 w-[250px] -translate-x-1/2 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-2 text-left text-xs font-normal leading-[18px] text-white shadow-lg"
        >
          {hint}
        </span>
      ) : null}
    </span>
  );
}

/* ------------------------------------------------------------------ */

function AddToolMenu({
  catalogue,
  attached,
  onToggle,
  onSelectAll,
}: {
  catalogue: AssistantTool[];
  attached: string[];
  onToggle: (id: string) => void;
  onSelectAll: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useDismiss(open, () => setOpen(false));

  const q = query.trim().toLowerCase();
  const rows = catalogue.filter(
    (t) => t.name.toLowerCase().includes(q) || t.type.toLowerCase().includes(q) || t.id.includes(q),
  );
  const allSelected = rows.length > 0 && rows.every((t) => attached.includes(t.id));

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-9 cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
      >
        <Plus className="h-4 w-4" />
        Add tool
      </button>

      {open ? (
        <div className="absolute left-0 top-full z-50 mt-1 w-[558px] overflow-hidden rounded-lg border border-zinc-800 bg-neutral-900 shadow-2xl">
          <div className="flex items-center gap-2 px-4 py-3">
            <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by name, type, or id"
              aria-label="Search by name, type, or id"
              className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/50"
            />
          </div>

          <div className="max-h-[330px] overflow-y-auto overscroll-contain pb-1">
            <button
              type="button"
              onClick={onSelectAll}
              className="flex w-full items-center gap-3 px-4 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
            >
              <Checkbox on={allSelected} />
              Select all
            </button>

            {rows.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-white/40">No tools match.</p>
            ) : (
              rows.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onToggle(t.id)}
                  className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-zinc-800"
                >
                  <Checkbox on={attached.includes(t.id)} />
                  <ToolGlyph />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-semibold text-white">{t.name}</span>
                      <span className="shrink-0 rounded bg-zinc-700 px-1.5 py-0.5 text-[11px] text-white/70">
                        {t.type}
                      </span>
                    </span>
                    <span className="mt-0.5 block truncate font-mono text-[11px] text-white/40">
                      {shortId(t.id)}
                    </span>
                  </span>
                </button>
              ))
            )}
          </div>

          <button
            type="button"
            className="flex w-full cursor-pointer items-center justify-center gap-1.5 border-t border-zinc-800 py-3 text-sm text-white transition-colors hover:bg-zinc-800"
          >
            <Plus className="h-4 w-4" />
            Add new tool
          </button>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */

function VersionSelect({
  value,
  options,
  onOpen,
  onChange,
}: {
  value: string;
  options: ToolVersionOption[];
  onOpen: () => void;
  onChange: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  // A pinned binding names a version id, and its versions are fetched only when this menu is
  // first opened. Falling back to options[0] would display "Latest" for a pinned attachment
  // until then -- showing the customer a binding they do not have, and inviting them to save
  // it. The pinned id is shown as itself until its label arrives.
  const known = options.find((v) => v.id === value);
  const selected =
    known ??
    (value === LATEST_VERSION_ID
      ? options[0]!
      : { id: value, badge: "Pinned", title: "Pinned version", subtitle: "", label: shortId(value) });

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label="Assign tool version"
        aria-expanded={open}
        onClick={() => {
          if (!open) onOpen();
          setOpen((v) => !v);
        }}
        className="flex h-7 cursor-pointer items-center gap-1 rounded-md border border-zinc-700 bg-neutral-900 px-2.5 text-sm text-white transition-colors hover:bg-zinc-800"
      >
        {selected.label}
        <ChevronDown className={cn("h-3.5 w-3.5 text-white/60 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div className="absolute left-0 top-full z-50 mt-2 w-[384px] overflow-hidden rounded-lg border border-zinc-800 bg-neutral-900 py-2 shadow-2xl">
          {options.map((v) => (
            <button
              key={v.id}
              type="button"
              onClick={() => {
                onChange(v.id);
                setOpen(false);
              }}
              className="flex w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-zinc-800"
            >
              <span className="shrink-0 rounded bg-zinc-700 px-1.5 py-0.5 text-[11px] text-white/70">
                {v.badge}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-white">{v.title}</span>
                <span className="block truncate text-xs text-white/50">{v.subtitle}</span>
              </span>
              {v.id === value ? <Check className="h-4 w-4 shrink-0 text-teal-400" /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */

function UnsavedChangesDialog({ onLeave, onStay }: { onLeave: () => void; onStay: () => void }) {
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4">
      <div
        role="dialog"
        aria-label="Unsaved Changes"
        className="w-full max-w-[600px] rounded-xl border border-zinc-800 bg-neutral-950 p-6 shadow-2xl"
      >
        <h3 className="text-lg font-semibold text-white">Unsaved Changes</h3>
        <p className="mt-2 text-sm leading-6 text-white/70">
          You have unsaved changes. If you navigate away, your changes will be lost. Publish to save your
          changes.
        </p>
        <p className="mt-4 flex gap-2 text-sm leading-6 text-white/70">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
          <span>
            Note: If you haven&apos;t made recent changes, please click Publish once to prevent this message in
            the future.
          </span>
        </p>
        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            onClick={onLeave}
            className="cursor-pointer rounded-md border border-zinc-700 bg-neutral-900 px-4 py-2 text-sm text-white transition-colors hover:bg-zinc-800"
          >
            Leave Anyway
          </button>
          <button
            type="button"
            onClick={onStay}
            className="cursor-pointer rounded-md bg-teal-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            Stay on this page
          </button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */

export type AttachedTool = { id: string; version: string };

/**
 * Attachments and the dirty flag are owned by the editor shell: this tab
 * unmounts whenever another editor tab is shown, and the selection has to
 * survive that.
 */
export function AssistantToolsTab({
  assistantId,
  catalogue,
  versionsByTool,
  onLoadVersions,
  attached,
  onAttachedChange,
  onDirty,
}: {
  assistantId: string;
  /** The organization's Tools, from the API. */
  catalogue: AssistantTool[];
  /** Real published versions per Tool. A pinned binding must name a version the server knows. */
  versionsByTool: Record<string, ToolVersionOption[]>;
  /** Asked to fetch one Tool's versions when its menu opens. */
  onLoadVersions: (toolId: string) => void;
  attached: AttachedTool[];
  onAttachedChange: (next: AttachedTool[]) => void;
  /** Marks the assistant as having unpublished changes. */
  onDirty: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<{ column: string; dir: "asc" | "desc" } | null>(null);

  // Ctrl/Cmd+F focuses the filter box, as the kbd hint advertises.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        document.getElementById("tools-filter")?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const attachedIds = attached.map((a) => a.id);

  /**
   * The menu for one Tool: follow-the-tool first, then its real published versions.
   *
   * A Tool with no published version yet offers only the latest entry -- there is nothing to
   * pin to, and offering a version that does not exist would fail on save.
   */
  const versionOptionsFor = (toolId: string): ToolVersionOption[] => [
    {
      id: LATEST_VERSION_ID,
      badge: "Current",
      title: "Always use current version",
      subtitle: "Dynamically update with tool",
      label: "Latest",
    },
    ...(versionsByTool[toolId] ?? []),
  ];

  const toggleTool = (id: string) => {
    onAttachedChange(
      attached.some((a) => a.id === id)
        ? attached.filter((a) => a.id !== id)
        : [...attached, { id, version: LATEST_VERSION_ID }],
    );
    onDirty();
  };

  const selectAll = () => {
    onAttachedChange(
      attached.length === catalogue.length
        ? []
        : catalogue.map((t) => ({ id: t.id, version: LATEST_VERSION_ID })),
    );
    onDirty();
  };

  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = attached
      .map((a) => ({ ...a, tool: catalogue.find((t) => t.id === a.id) }))
      .filter((r): r is AttachedTool & { tool: AssistantTool } => r.tool !== undefined)
      .filter((r) => r.tool.name.toLowerCase().includes(q) || r.tool.type.toLowerCase().includes(q));

    if (!sort) return list;
    return [...list].sort((a, b) => {
      const key = sort.column === "Type" ? "type" : "name";
      const cmp = a.tool[key].localeCompare(b.tool[key]);
      return sort.dir === "asc" ? cmp : -cmp;
    });
  }, [attached, catalogue, filter, sort]);

  const toggleSort = (column: string) =>
    setSort((prev) =>
      prev && prev.column === column
        ? { column, dir: prev.dir === "asc" ? "desc" : "asc" }
        : { column, dir: "asc" },
    );

  const sortableHeader = (column: string, className?: string) => {
    const active = sort?.column === column;
    return (
      <button
        type="button"
        onClick={() => toggleSort(column)}
        aria-label={`Sort by ${column}`}
        className={cn(
          "flex cursor-pointer items-center gap-1 text-left text-sm transition-colors hover:text-white",
          active ? "text-white" : "text-white/70",
          className,
        )}
      >
        {column}
        <ChevronsUpDown className={cn("h-3 w-3", active ? "text-teal-400" : "text-white/40")} />
      </button>
    );
  };

  return (
    <div className="flex h-full flex-col" data-assistant-id={assistantId}>
      {/* Toolbar */}
      <div className="flex items-center gap-3 px-4 pt-4">
        <AddToolMenu catalogue={catalogue} attached={attachedIds} onToggle={toggleTool} onSelectAll={selectAll} />

        <div className="flex h-9 w-[290px] items-center gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3">
          <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
          <input
            id="tools-filter"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter tools"
            aria-label="Filter tools"
            className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/50"
          />
          <span className="flex shrink-0 gap-1">
            <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 text-[10px] text-white/60">
              Ctrl
            </kbd>
            <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 text-[10px] text-white/60">
              F
            </kbd>
          </span>
        </div>

        <span className="ml-auto text-sm text-white/60">
          {rows.length} {rows.length === 1 ? "tool" : "tools"}
        </span>
      </div>

      {/* Table header */}
      <div className="mt-4 grid grid-cols-[minmax(0,1fr)_240px_minmax(0,420px)_40px] items-center gap-4 border-b border-zinc-800 px-4 pb-2.5">
        {sortableHeader("Tool Name")}
        {sortableHeader("Type")}
        <span className="flex items-center gap-1.5 text-sm text-white/70">
          Assign Tool Version
          <InfoDot hint={VERSION_INFO} />
        </span>
        <span />
      </div>

      {rows.length === 0 ? (
        <p className="py-16 text-center text-sm text-white/50">No Tools Attached Yet</p>
      ) : (
        rows.map((row) => (
          <div
            key={row.id}
            className="grid grid-cols-[minmax(0,1fr)_240px_minmax(0,420px)_40px] items-start gap-4 border-b border-zinc-900 px-4 py-4"
          >
            <div className="flex min-w-0 gap-3">
              <ToolGlyph />
              <div className="min-w-0">
                <button
                  type="button"
                  className="cursor-pointer truncate text-sm font-medium text-teal-400 hover:underline"
                >
                  {row.tool.name}
                </button>
                <div className="mt-0.5 flex items-center gap-1.5">
                  <span className="truncate font-mono text-[11px] text-white/40">{row.tool.id}</span>
                  <button
                    type="button"
                    aria-label="Copy tool ID"
                    onClick={() => navigator.clipboard?.writeText(row.tool.id)}
                    className="shrink-0 cursor-pointer text-white/40 transition-colors hover:text-white"
                  >
                    <Copy className="h-3 w-3" />
                  </button>
                </div>
                <p className="mt-1.5 text-sm text-white/70">{row.tool.description}</p>
              </div>
            </div>

            <span className="text-sm text-white/80">{row.tool.type}</span>

            <div>
              <VersionSelect
                value={row.version}
                options={versionOptionsFor(row.id)}
                onOpen={() => onLoadVersions(row.id)}
                onChange={(v) => {
                  onAttachedChange(attached.map((a) => (a.id === row.id ? { ...a, version: v } : a)));
                  onDirty();
                }}
              />
              <p className="mt-2 text-xs text-white/50">
                {row.version === "current"
                  ? "Tool will dynamically update to the latest version."
                  : "Assistant is locked to this published version."}
              </p>
            </div>

            <button
              type="button"
              aria-label={`Remove ${row.tool.name}`}
              onClick={() => toggleTool(row.id)}
              className="flex h-7 w-7 cursor-pointer items-center justify-center justify-self-end rounded-md text-white/50 transition-colors hover:bg-red-500/10 hover:text-red-400"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        ))
      )}
    </div>
  );
}

export { UnsavedChangesDialog };
