"use client";

import { useState } from "react";
import Link from "next/link";
import {
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Code2,
  Copy,
  HelpCircle,
  MessageSquare,
  MoreVertical,
  PhoneCall,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { useDismiss } from "../assistants/panel-primitives";
import { TalkVariablesPopover } from "./SquadCanvasPanels";
import type { SquadVariable } from "@/types/acalys-squad";

type SquadTopBarProps = {
  name: string;
  squadId: string;
  variables: SquadVariable[];
  dirty: boolean;
  composerOpen: boolean;
  configOpen: boolean;
  chatOpen: boolean;
  onRename: (name: string) => void;
  onVariablesChange: (next: SquadVariable[]) => void;
  onToggleComposer: () => void;
  onToggleConfig: () => void;
  onToggleChat: () => void;
  onTalk: () => void;
  /** True while the save request is in flight. */
  saving?: boolean;
  onSave: () => void;
  onDiscard: () => void;
  onDelete: () => void;
};

export function SquadTopBar({
  name,
  squadId,
  variables,
  dirty,
  composerOpen,
  configOpen,
  chatOpen,
  onRename,
  onVariablesChange,
  onToggleComposer,
  onToggleConfig,
  onToggleChat,
  onTalk,
  saving = false,
  onSave,
  onDiscard,
  onDelete,
}: SquadTopBarProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [showVariables, setShowVariables] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [copied, setCopied] = useState(false);

  const variablesRef = useDismiss(showVariables, () => setShowVariables(false));
  const moreRef = useDismiss(showMore, () => setShowMore(false));
  const [showSaveMenu, setShowSaveMenu] = useState(false);
  const saveRef = useDismiss(showSaveMenu, () => setShowSaveMenu(false));

  const commit = () => {
    setEditing(false);
    const next = draft.trim();
    if (next && next !== name) onRename(next);
    else setDraft(name);
  };

  const copyId = () => {
    navigator.clipboard?.writeText(squadId);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <header className="flex h-[68px] shrink-0 items-center justify-between border-b border-zinc-800 px-4">
      <div className="flex min-w-0 items-center gap-2">
        <Link
          href="/squads"
          aria-label="Back to squads"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-white/70 transition-colors hover:bg-white/5 hover:text-white"
        >
          <ChevronLeft className="h-5 w-5" />
        </Link>

        <div className="min-w-0">
          {editing ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === "Enter") commit();
                if (e.key === "Escape") {
                  setDraft(name);
                  setEditing(false);
                }
              }}
              aria-label="Squad name"
              className="w-64 rounded-md border border-teal-500/60 bg-black px-2 py-0.5 text-lg font-bold text-white outline-none"
            />
          ) : (
            <button
              type="button"
              onClick={() => {
                setDraft(name);
                setEditing(true);
              }}
              className="block cursor-pointer truncate text-lg font-bold leading-6 text-white"
            >
              {name}
            </button>
          )}

          <button
            type="button"
            onClick={copyId}
            title={squadId}
            className="mt-0.5 flex cursor-pointer items-center gap-1.5 font-mono text-xs text-white/45 transition-colors hover:text-white/70"
          >
            <span className="max-w-[220px] truncate">{squadId}</span>
            <Copy className="h-3 w-3 shrink-0" />
            {copied ? <span className="text-teal-400">copied</span> : null}
          </button>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onToggleComposer}
          aria-pressed={composerOpen}
          className={cn(
            "flex cursor-pointer items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium text-white transition-colors",
            composerOpen
              ? "border-teal-500/40 bg-teal-500/10"
              : "border-zinc-800 bg-zinc-900/60 hover:bg-zinc-800",
          )}
        >
          <ComposerIcon className="text-teal-400" />
          Composer
        </button>

        <IconToggle label="Squad configuration" active={configOpen} onClick={onToggleConfig}>
          <Code2 className="h-4 w-4" />
        </IconToggle>
        <IconToggle label="Chat with squad" active={chatOpen} onClick={onToggleChat}>
          <MessageSquare className="h-4 w-4" />
        </IconToggle>

        <div ref={variablesRef} className="relative flex items-stretch">
          <button
            type="button"
            onClick={onTalk}
            className="flex cursor-pointer items-center gap-1.5 rounded-l-md bg-teal-600 px-3 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-teal-500"
          >
            <PhoneCall className="h-4 w-4" />
            Talk
          </button>
          <button
            type="button"
            aria-label="Call variables"
            aria-expanded={showVariables}
            onClick={() => setShowVariables((v) => !v)}
            className="flex cursor-pointer items-center rounded-r-md border-l border-teal-700/60 bg-teal-600 px-1.5 text-white transition-colors hover:bg-teal-500"
          >
            {showVariables ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          </button>

          {showVariables ? (
            <TalkVariablesPopover variables={variables} onChange={onVariablesChange} />
          ) : null}
        </div>

        <div ref={saveRef} className="relative flex items-stretch">
          <button
            type="button"
            onClick={onSave}
            disabled={saving}
            aria-busy={saving}
            // The unsaved state belongs in the button's NAME, not in a nested labelled span:
            // a span carrying its own aria-label inside the button made the accessible name
            // "Save Unsaved changes", so assistive tech announced the indicator as part of the
            // action. The dot is decorative now and the state is said once, here.
            aria-label={saving ? "Saving" : dirty ? "Save, unsaved changes" : "Save"}
            className="relative flex cursor-pointer items-center rounded-l-md bg-teal-600 px-4 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-teal-500 disabled:cursor-wait disabled:opacity-70"
          >
            {saving ? "Saving…" : "Save"}
            {dirty && !saving ? (
              <span
                aria-hidden="true"
                className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-amber-400"
              />
            ) : null}
          </button>
          <button
            type="button"
            aria-label="Save options"
            aria-expanded={showSaveMenu}
            onClick={() => setShowSaveMenu((v) => !v)}
            className="flex cursor-pointer items-center rounded-r-md border-l border-teal-700/60 bg-teal-600 px-1.5 text-white transition-colors hover:bg-teal-500"
          >
            <ChevronDown className="h-4 w-4" />
          </button>

          {showSaveMenu ? (
            <div className="absolute right-0 top-10 z-[80] w-48 rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-2xl">
              <button
                type="button"
                // Disabled rather than hidden when clean: the entry vanishing as
                // soon as a save lands reads as the menu breaking.
                disabled={!dirty}
                onClick={() => {
                  setShowSaveMenu(false);
                  onDiscard();
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-white transition-colors enabled:cursor-pointer enabled:hover:bg-zinc-800 disabled:text-white/35"
              >
                <Trash2 className="h-4 w-4" />
                Discard Changes
              </button>
            </div>
          ) : null}
        </div>

        <div ref={moreRef} className="relative">
          <button
            type="button"
            aria-label="Squad actions"
            aria-expanded={showMore}
            onClick={() => setShowMore((v) => !v)}
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/70 transition-colors hover:bg-white/5 hover:text-white"
          >
            <MoreVertical className="h-4 w-4" />
          </button>

          {showMore ? (
            <div className="absolute right-0 top-9 z-[80] w-40 rounded-md border border-zinc-700 bg-neutral-900 py-1 shadow-2xl">
              <button
                type="button"
                onClick={() => setShowMore(false)}
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
              >
                <HelpCircle className="h-4 w-4" />
                Help
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowMore(false);
                  onDelete();
                }}
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-red-400 transition-colors hover:bg-zinc-800"
              >
                <Trash2 className="h-4 w-4" />
                Delete
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </header>
  );
}

function IconToggle({
  label,
  active,
  onClick,
  children,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "flex h-8 w-8 cursor-pointer items-center justify-center rounded-md border transition-colors",
        active
          ? "border-teal-500/40 bg-teal-500/10 text-teal-400"
          : "border-zinc-800 bg-zinc-900/60 text-white/70 hover:bg-zinc-800 hover:text-white",
      )}
    >
      {children}
    </button>
  );
}
