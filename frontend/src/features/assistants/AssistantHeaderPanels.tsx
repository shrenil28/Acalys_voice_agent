"use client";

import { useMemo, useRef, useState } from "react";
import {
  Code2,
  History,
  CopyPlus,
  BookOpen,
  Trash2,
  Search,
  ArrowDownUp,
  Copy,
  WrapText,
  X,
  Check,
  ArrowDown,
  MessageSquare,
  CreditCard,
} from "lucide-react";
import { cn } from "@/lib/utils";
import Image from "next/image";
import { PanelShell, useDismiss } from "./panel-primitives";

/** The Composer mark, reused from the header button so both match. */
const COMPOSER_ICON = "/assets/assistants/icons/icon-35.svg";

function ComposerIcon({ size = 16 }: { size?: number }) {
  return <Image src={COMPOSER_ICON} alt="" width={size} height={size} />;
}

/* ------------------------------------------------------------------ */
/* ⋮ actions menu                                                      */
/* ------------------------------------------------------------------ */

export type MoreAction = "configuration" | "version-history" | "duplicate" | "docs" | "delete";

const MORE_ACTIONS: { id: MoreAction; label: string; icon: React.ReactNode; danger?: boolean }[] = [
  { id: "configuration", label: "Configuration", icon: <Code2 className="h-4 w-4" /> },
  { id: "version-history", label: "Version History", icon: <History className="h-4 w-4" /> },
  { id: "duplicate", label: "Duplicate", icon: <CopyPlus className="h-4 w-4" /> },
  { id: "docs", label: "Docs", icon: <BookOpen className="h-4 w-4" /> },
  { id: "delete", label: "Delete", icon: <Trash2 className="h-4 w-4" />, danger: true },
];

export function MoreActionsMenu({ onSelect }: { onSelect: (action: MoreAction) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label="Assistant actions"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
      >
        ⋮
      </button>

      {open ? (
        <div className="absolute right-0 top-full z-[60] mt-1 w-[180px] rounded-xl border border-zinc-800 bg-neutral-900 py-1 shadow-2xl">
          {MORE_ACTIONS.map((a) => (
            <button
              key={a.id}
              type="button"
              onClick={() => {
                onSelect(a.id);
                setOpen(false);
              }}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors hover:bg-zinc-800",
                a.danger ? "text-red-400" : "text-white/85",
              )}
            >
              {a.icon}
              {a.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Configuration (JSON viewer)                                         */
/* ------------------------------------------------------------------ */

/** Colours a single JSON line: keys, strings, numbers, literals. */
function highlight(line: string) {
  const tokens: React.ReactNode[] = [];
  const re = /("(?:[^"\\]|\\.)*")(\s*:)?|(\b-?\d+(?:\.\d+)?\b)|(\btrue\b|\bfalse\b|\bnull\b)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;

  while ((m = re.exec(line)) !== null) {
    if (m.index > last) tokens.push(line.slice(last, m.index));
    if (m[1] !== undefined) {
      tokens.push(
        <span key={key++} className={m[2] ? "text-sky-300" : "text-amber-200"}>
          {m[1]}
        </span>,
      );
      if (m[2]) tokens.push(m[2]);
    } else if (m[3] !== undefined) {
      tokens.push(
        <span key={key++} className="text-orange-300">
          {m[3]}
        </span>,
      );
    } else if (m[4] !== undefined) {
      tokens.push(
        <span key={key++} className="text-purple-300">
          {m[4]}
        </span>,
      );
    }
    last = re.lastIndex;
  }
  if (last < line.length) tokens.push(line.slice(last));
  return tokens;
}

function IconButton({
  label,
  onClick,
  active,
  children,
}: {
  label: string;
  onClick: () => void;
  active?: boolean;
  children: React.ReactNode;
}) {
  return (
    <span className="group/btn relative">
      <button
        type="button"
        aria-label={label}
        onClick={onClick}
        className={cn(
          "flex h-8 w-8 cursor-pointer items-center justify-center rounded-md border border-zinc-800 transition-colors hover:bg-zinc-800",
          active ? "text-teal-400" : "text-white/60",
        )}
      >
        {children}
      </button>
      <span className="pointer-events-none absolute right-0 top-full z-50 mt-1 hidden whitespace-nowrap rounded-md border border-zinc-700 bg-zinc-800 px-2 py-1 text-xs text-white group-hover/btn:block">
        {label}
      </span>
    </span>
  );
}

export function ConfigurationPanel({
  config,
  onClose,
}: {
  config: unknown;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [wrap, setWrap] = useState(true);
  const [ascending, setAscending] = useState(true);
  const [copiedLine, setCopiedLine] = useState<number | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const lines = useMemo(() => JSON.stringify(config, null, 2).split("\n"), [config]);
  const q = query.trim().toLowerCase();
  const matches = q ? lines.filter((l) => l.toLowerCase().includes(q)).length : 0;

  return (
    <PanelShell
      icon={<Code2 className="h-4 w-4" />}
      title="Configuration"
      onClose={onClose}
      defaultWidth={620}
      overlay
    >
      <div className="flex items-center gap-2">
        <IconButton label={wrap ? "Disable line wrap" : "Enable line wrap"} active={wrap} onClick={() => setWrap((v) => !v)}>
          <WrapText className="h-4 w-4" />
        </IconButton>

        <div className="flex h-8 flex-1 items-center gap-2 rounded-md border border-zinc-800 bg-black/40 px-2.5">
          <Search className="h-3.5 w-3.5 shrink-0 text-white/40" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search"
            aria-label="Search configuration"
            className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
          />
          {q ? (
            <span className="shrink-0 text-xs text-white/40">{matches}</span>
          ) : (
            <span className="flex shrink-0 gap-1">
              <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 text-[10px] text-white/60">Ctrl</kbd>
              <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 text-[10px] text-white/60">D</kbd>
            </span>
          )}
        </div>

        <IconButton label="Sort keys" active={!ascending} onClick={() => setAscending((v) => !v)}>
          <ArrowDownUp className="h-4 w-4" />
        </IconButton>
        <IconButton
          label="Copy all"
          onClick={() => navigator.clipboard?.writeText(lines.join("\n"))}
        >
          <Copy className="h-4 w-4" />
        </IconButton>
      </div>

      <div className="relative">
        <div
          ref={scrollRef}
          className="hide-scrollbar max-h-[calc(100vh-190px)] overflow-auto rounded-lg border border-zinc-800 bg-black/40 py-2 font-mono text-xs leading-6"
        >
          {lines.map((line, i) => {
            const isMatch = q.length > 0 && line.toLowerCase().includes(q);
            return (
              <div
                key={i}
                className={cn(
                  "group/line flex gap-3 px-2 transition-colors hover:bg-white/5",
                  isMatch && "bg-teal-500/10",
                )}
              >
                <span className="w-8 shrink-0 select-none text-right text-white/25">{i + 1}</span>
                <span className={cn("min-w-0 flex-1 text-white/85", wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre")}>
                  {highlight(line)}
                </span>
                <button
                  type="button"
                  aria-label={`Copy line ${i + 1}`}
                  onClick={() => {
                    navigator.clipboard?.writeText(line);
                    setCopiedLine(i);
                  }}
                  className="shrink-0 cursor-pointer text-white/0 transition-colors group-hover/line:text-white/40 hover:!text-white"
                >
                  {copiedLine === i ? <Check className="h-3 w-3 text-teal-400" /> : <Copy className="h-3 w-3" />}
                </button>
              </div>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" })}
          className="absolute bottom-3 right-3 flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-700 bg-neutral-900 px-2.5 py-1.5 text-xs text-white shadow-lg transition-colors hover:bg-zinc-800"
        >
          <ArrowDown className="h-3 w-3" />
          Jump to Bottom
        </button>
      </div>
    </PanelShell>
  );
}

/* ------------------------------------------------------------------ */
/* Version history                                                     */
/* ------------------------------------------------------------------ */

export type AssistantVersion = {
  id: string;
  label: string;
  name: string;
  description: string;
  published: string;
  current: boolean;
};

export function VersionHistoryPanel({
  versions,
  onClose,
  onEdit,
}: {
  versions: AssistantVersion[];
  onClose: () => void;
  onEdit: (version: AssistantVersion) => void;
}) {
  const [detail, setDetail] = useState<AssistantVersion | null>(null);

  return (
    <>
      <PanelShell
        icon={<History className="h-4 w-4" />}
        title="Version History"
        onClose={onClose}
        defaultWidth={590}
        overlay
      >
        <p className="text-xs text-white/50">Yesterday</p>
        <div className="space-y-2">
          {versions.map((v) => (
            <button
              key={v.id}
              type="button"
              onClick={() => setDetail(v)}
              className={cn(
                "w-full cursor-pointer rounded-xl border px-4 py-3 text-left transition-colors",
                v.current
                  ? "border-teal-500/40 bg-teal-500/10"
                  : "border-zinc-800/80 bg-zinc-900/30 hover:bg-zinc-800/40",
              )}
            >
              <span className="flex items-center gap-2">
                <span className="rounded border border-teal-500/40 px-1.5 py-0.5 font-mono text-[10px] text-teal-400">
                  {v.label}
                </span>
                <span className="text-sm font-semibold text-white">{v.name}</span>
                {v.current ? (
                  <span className="flex items-center gap-1 rounded border border-teal-500/40 px-1.5 py-0.5 text-[11px] text-teal-400">
                    <Check className="h-3 w-3" />
                    Current
                  </span>
                ) : null}
              </span>
              <span className="mt-1 block text-xs text-white/50">{v.published}</span>
            </button>
          ))}
        </div>
      </PanelShell>

      {detail ? (
        <VersionDetailModal
          version={detail}
          onClose={() => setDetail(null)}
          onEdit={() => {
            onEdit(detail);
            setDetail(null);
          }}
        />
      ) : null}
    </>
  );
}

function ModalShell({
  children,
  onClose,
  width = 670,
}: {
  children: React.ReactNode;
  onClose: () => void;
  width?: number;
}) {
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <div
        role="dialog"
        style={{ maxWidth: width }}
        onClick={(e) => e.stopPropagation()}
        className="w-full rounded-xl border border-zinc-800 bg-neutral-950 p-6 shadow-2xl"
      >
        {children}
      </div>
    </div>
  );
}

function VersionDetailModal({
  version,
  onClose,
  onEdit,
}: {
  version: AssistantVersion;
  onClose: () => void;
  onEdit: () => void;
}) {
  return (
    <ModalShell onClose={onClose}>
      <div className="flex items-start justify-between gap-4">
        <h3 className="flex items-center gap-2 text-lg font-semibold text-white">
          <span className="rounded border border-zinc-700 px-1.5 py-0.5 font-mono text-[10px] text-white/70">
            {version.label}
          </span>
          {version.name}
        </h3>
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <dl className="mt-5 space-y-3 text-sm">
        {[
          ["Name", version.name],
          ["Description", version.description || "No description"],
          ["Published", version.published],
        ].map(([label, value]) => (
          <div key={label} className="grid grid-cols-[140px_minmax(0,1fr)] gap-4">
            <dt className="text-xs uppercase tracking-wide text-white/40">{label}</dt>
            <dd className={cn(label === "Published" ? "font-medium text-white" : "text-white/80")}>{value}</dd>
          </div>
        ))}
      </dl>

      <div className="mt-6 flex justify-end">
        <button
          type="button"
          onClick={onEdit}
          className="cursor-pointer rounded-md border border-zinc-700 bg-neutral-900 px-4 py-2 text-sm text-white transition-colors hover:bg-zinc-800"
        >
          Edit
        </button>
      </div>
    </ModalShell>
  );
}

export function EditVersionModal({
  version,
  onClose,
  onSave,
}: {
  version: AssistantVersion;
  onClose: () => void;
  onSave: (name: string, description: string) => void;
}) {
  const [name, setName] = useState(version.name === "Untitled version" ? "" : version.name);
  const [description, setDescription] = useState(version.description);

  return (
    <ModalShell onClose={onClose}>
      <div className="flex items-start justify-between gap-4">
        <h3 className="flex items-center gap-2 text-lg font-semibold text-white">
          <span className="rounded border border-zinc-700 px-1.5 py-0.5 font-mono text-[10px] text-white/70">
            {version.label}
          </span>
          Edit version details
        </h3>
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/60 transition-colors hover:bg-white/5 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="mt-5 grid grid-cols-[140px_minmax(0,1fr)] items-start gap-4">
        <label htmlFor="version-name" className="pt-2 text-sm font-medium text-white">
          Version Name
        </label>
        <input
          id="version-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Quick Prompt Update"
          className="w-full rounded-lg border border-zinc-800 bg-black/40 px-3 py-2.5 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
        />

        <label htmlFor="version-description" className="pt-2 text-sm font-medium text-white">
          Description
          <span className="mt-0.5 block text-xs font-normal text-white/50">(optional)</span>
        </label>
        <textarea
          id="version-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={4}
          placeholder="What changed in this version?"
          className="w-full resize-y rounded-lg border border-zinc-800 bg-black/40 px-3 py-2.5 text-sm leading-5 text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
        />
      </div>

      <div className="mt-6 flex justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="cursor-pointer rounded-md border border-zinc-700 bg-neutral-900 px-4 py-2 text-sm text-white transition-colors hover:bg-zinc-800"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => onSave(name.trim() || "Untitled version", description)}
          className="cursor-pointer rounded-md bg-teal-600 px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-teal-500"
        >
          Save
        </button>
      </div>
    </ModalShell>
  );
}

/* ------------------------------------------------------------------ */
/* Version pill dropdown                                               */
/* ------------------------------------------------------------------ */

export function VersionPillMenu({
  versions,
  onViewFullHistory,
  children,
}: {
  versions: AssistantVersion[];
  onViewFullHistory: () => void;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const current = versions.find((v) => v.current) ?? versions[0];

  return (
    <div ref={ref} className="relative inline-flex items-center">
      <span className="contents" onClick={() => setOpen((v) => !v)}>
        {children}
      </span>

      {open ? (
        <div className="absolute left-0 top-full z-[60] mt-2 w-[380px] rounded-xl border border-zinc-800 bg-neutral-900 shadow-2xl">
          <p className="border-b border-zinc-800 px-4 py-2.5 text-sm font-semibold text-white">
            Versions <span className="ml-1 text-xs font-normal text-white/40">{versions.length}</span>
          </p>
          <div className="px-4 py-3">
            <span className="flex items-center gap-2">
              <span className="rounded border border-teal-500/40 px-1.5 py-0.5 font-mono text-[10px] text-teal-400">
                {current.label}
              </span>
              <span className="text-sm font-semibold text-white">{current.name}</span>
              {current.current ? (
                <span className="flex items-center gap-1 rounded border border-teal-500/40 px-1.5 py-0.5 text-[11px] text-teal-400">
                  <Check className="h-3 w-3" />
                  Current
                </span>
              ) : null}
            </span>
            <span className="mt-1 block text-xs text-white/50">{current.published}</span>
          </div>
          <div className="flex items-center gap-3 border-t border-zinc-800 px-4 py-2.5">
            <button
              type="button"
              onClick={() => {
                onViewFullHistory();
                setOpen(false);
              }}
              className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-black/30 px-2.5 py-1.5 text-xs text-white transition-colors hover:bg-zinc-800"
            >
              <History className="h-3.5 w-3.5" />
              View Full History
            </button>
            <span className="text-xs text-white/40">Last published Aug 16</span>
          </div>
          <p className="px-4 pb-3 text-[11px] text-white/40">Times shown in your local timezone</p>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Talk dropdown + variables                                           */
/* ------------------------------------------------------------------ */

export type TalkAction = "chat" | "copy-demo-link" | "variables";

export function TalkMenu({ onSelect, children }: { onSelect: (a: TalkAction) => void; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));

  const items: { id: TalkAction; label: string }[] = [
    { id: "chat", label: "Chat" },
    { id: "copy-demo-link", label: "Copy Demo Link" },
    { id: "variables", label: "Variables" },
  ];

  return (
    <div ref={ref} className="relative inline-flex items-stretch">
      <span className="contents" onClick={() => setOpen((v) => !v)}>
        {children}
      </span>
      {open ? (
        <div className="absolute right-0 top-full z-[60] mt-1 w-[180px] rounded-xl border border-zinc-800 bg-neutral-900 py-1 shadow-2xl">
          {items.map((i) => (
            <button
              key={i.id}
              type="button"
              onClick={() => {
                onSelect(i.id);
                setOpen(false);
              }}
              className="flex w-full cursor-pointer items-center px-3 py-2 text-left text-sm text-white/85 transition-colors hover:bg-zinc-800"
            >
              {i.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function VariablesPopover({ onClose }: { onClose: () => void }) {
  const [vars, setVars] = useState<{ id: string; name: string; value: string }[]>([]);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const ref = useDismiss(true, onClose);

  const add = () => {
    if (!name.trim()) return;
    setVars((prev) => [...prev, { id: crypto.randomUUID(), name: name.trim(), value }]);
    setName("");
    setValue("");
  };

  return (
    <div ref={ref} className="fixed right-[300px] top-[60px] z-[80] w-[360px] rounded-xl border border-zinc-800 bg-neutral-900 shadow-2xl">
      <div className="border-b border-zinc-800 px-4 py-3">
        <p className="text-sm font-semibold text-white">Variables</p>
        <p className="mt-1 text-xs leading-[18px] text-white/50">
          Values substituted into <code className="font-mono text-white/70">{"{{name}}"}</code> placeholders in
          your prompts when this call starts.
        </p>
      </div>
      <div className="flex items-center gap-2 px-4 py-3">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="name"
          aria-label="Variable name"
          className="min-w-0 flex-1 rounded-md border border-zinc-800 bg-black/40 px-2.5 py-1.5 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
        />
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          placeholder="value"
          aria-label="Variable value"
          className="min-w-0 flex-1 rounded-md border border-zinc-800 bg-black/40 px-2.5 py-1.5 text-sm text-white outline-none placeholder:text-white/40 focus-visible:border-teal-500"
        />
        <button
          type="button"
          aria-label="Add variable"
          onClick={add}
          className="shrink-0 cursor-pointer text-white/60 transition-colors hover:text-white"
        >
          +
        </button>
      </div>
      <div className="px-4 pb-3">
        {vars.length === 0 ? (
          <p className="text-center text-xs text-white/40">No variables added yet.</p>
        ) : (
          <div className="space-y-1">
            {vars.map((v) => (
              <div key={v.id} className="flex items-center gap-2 text-xs">
                <code className="font-mono text-teal-300">{`{{${v.name}}}`}</code>
                <span className="min-w-0 flex-1 truncate text-white/70">{v.value}</span>
                <button
                  type="button"
                  aria-label={`Remove ${v.name}`}
                  onClick={() => setVars((prev) => prev.filter((x) => x.id !== v.id))}
                  className="cursor-pointer text-white/40 hover:text-red-400"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Composer + Chat panels                                              */
/* ------------------------------------------------------------------ */

/** Suggestions shown before a thread has started. */
const COMPOSER_ACTIONS = [
  { id: "build", label: "Build", hint: "Walk me through building an agent" },
  { id: "debug", label: "Debug", hint: "Diagnose recent call failures" },
  { id: "analyze", label: "Analyze", hint: "Review call analytics for the week" },
  { id: "test", label: "Test", hint: "Start a test call with my agent" },
];

type ComposerMessage = { id: string; role: "user" | "assistant"; text: string };

export function ComposerPanel({
  subject,
  onClose,
  placeholder = "Why is it repeating itself?",
  quickActions = true,
  overlay,
}: {
  /** What this Composer is scoped to — an assistant name, "your squads", etc. */
  subject: string;
  onClose: () => void;
  placeholder?: string;
  /** The canvas floats its panels instead of squeezing the editor beside them. */
  overlay?: boolean;
  /**
   * The assistant editor's Composer offers "Improve this agent" plus a grid of
   * starters. The list-level Composers open bare, with only the prompt row.
   */
  quickActions?: boolean;
}) {
  const [prompt, setPrompt] = useState("");
  const [messages, setMessages] = useState<ComposerMessage[]>([]);

  const send = (text: string) => {
    const body = text.trim();
    if (!body) return;
    setMessages((prev) => [
      ...prev,
      { id: crypto.randomUUID(), role: "user", text: body },
      {
        id: crypto.randomUUID(),
        role: "assistant",
        // Placeholder until the Composer is connected to a real backend.
        text: `Looking at ${subject}… I'll need to be connected to your workspace before I can answer that.`,
      },
    ]);
    setPrompt("");
  };

  return (
    <PanelShell
      icon={<ComposerIcon />}
      title="Composer"
      onClose={onClose}
      overlay={overlay}
      defaultWidth={590}
      footer={
        <div className="flex w-full items-center gap-2 rounded-xl border border-zinc-800 bg-black/40 px-3 py-2">
          <span className="text-lg leading-none text-white/40">+</span>
          <input
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send(prompt);
              }
            }}
            placeholder={placeholder}
            aria-label="Ask the composer"
            className="w-full bg-transparent text-sm text-white outline-none placeholder:text-white/40"
          />
          <button
            type="button"
            aria-label="Send"
            disabled={!prompt.trim()}
            onClick={() => send(prompt)}
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-zinc-800 text-white transition-colors hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            ↑
          </button>
        </div>
      }
    >
      {messages.length === 0 ? (
        <div
          className={cn(
            "flex flex-col items-center justify-center",
            // Without the starters there is nothing to anchor to the top, so the
            // prompt centres in the panel instead.
            quickActions ? "py-16" : "min-h-full",
          )}
        >
          <span className="flex h-14 w-14 items-center justify-center rounded-2xl border border-teal-500/30 bg-teal-500/10">
            <ComposerIcon size={26} />
          </span>
          <p className="mt-5 text-sm text-white/70">
            Ask anything about your agents, calls, or workflows.
          </p>
          {quickActions ? (
            <>
              <button
                type="button"
                onClick={() => send(`Improve ${subject}`)}
                className="mt-5 flex cursor-pointer items-center gap-1.5 rounded-lg bg-teal-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-teal-500"
              >
                <ComposerIcon size={14} />
                Improve this agent
              </button>

              <div className="mt-8 grid w-full grid-cols-2 gap-3">
                {COMPOSER_ACTIONS.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => send(a.hint)}
                    className="cursor-pointer rounded-xl border border-zinc-800/80 bg-zinc-900/30 px-4 py-4 text-center transition-colors hover:bg-zinc-800/50"
                  >
                    <span className="block text-sm font-semibold text-white">{a.label}</span>
                    <span className="mt-1 block text-xs leading-[18px] text-white/50">{a.hint}</span>
                  </button>
                ))}
              </div>
            </>
          ) : null}
        </div>
      ) : (
        <div className="space-y-4">
          {messages.map((m) => (
            <div key={m.id}>
              <p className={cn("text-xs font-medium", m.role === "user" ? "text-white/50" : "text-teal-400")}>
                {m.role === "user" ? "You" : "Composer"}
              </p>
              <p
                className={cn(
                  "mt-1.5 rounded-xl px-4 py-3 text-sm leading-6",
                  m.role === "user"
                    ? "border border-zinc-800 bg-zinc-900/50 text-white/90"
                    : "border border-teal-500/25 bg-teal-500/10 text-white",
                )}
              >
                {m.text}
              </p>
            </div>
          ))}
        </div>
      )}
    </PanelShell>
  );
}

export function ChatPanel({
  firstMessage,
  onClose,
  title = "Chat with Assistant",
  overlay,
}: {
  firstMessage: string;
  onClose: () => void;
  /** Squads open the same panel scoped to the whole squad. */
  title?: string;
  /** The canvas floats its panels instead of squeezing the editor beside them. */
  overlay?: boolean;
}) {
  return (
    <PanelShell
      icon={<MessageSquare className="h-4 w-4" />}
      title={title}
      onClose={onClose}
      overlay={overlay}
      defaultWidth={590}
      footer={
        <div className="w-full rounded-xl border border-zinc-800 bg-black/20 px-4 py-5 text-center">
          <CreditCard className="mx-auto h-6 w-6 text-white/50" />
          <p className="mt-3 text-sm font-semibold text-white">Payment method required</p>
          <p className="mt-1 text-xs leading-[18px] text-white/60">
            Pay-as-you-go orgs need a card on file to use chat. Add one in Settings › Billing › Payment method.
          </p>
          <button
            type="button"
            className="mt-4 cursor-pointer rounded-lg bg-teal-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            Add payment method
          </button>
        </div>
      }
    >
      <div>
        <p className="text-xs font-medium text-teal-400">Assistant</p>
        <p className="mt-2 rounded-xl border border-teal-500/25 bg-teal-500/10 px-4 py-3 text-sm leading-6 text-white">
          {firstMessage}
        </p>
      </div>
    </PanelShell>
  );
}
