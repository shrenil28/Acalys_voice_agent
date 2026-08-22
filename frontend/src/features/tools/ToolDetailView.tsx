"use client";

import { useState } from "react";
import { ArrowUpRight, Check, ChevronDown, Code2, Copy, MoreVertical } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon, SidebarCollapseIcon } from "@/components/dashboard/icons";
import { useDismiss } from "../assistants/panel-primitives";
import { ToolCard } from "./ToolCard";
import { toolTypeDef } from "./tool-types";
import { ToolTypeSections } from "./ToolTypeSections";
import { OptionsFields, hasExecutionOptions, hasOwnSettingsCard } from "./ToolExecutionSections";
import { MessagesCard } from "./MessagesCard";
import type { AcalysTool } from "@/types/acalys-tool";
import { acalysDocsUrl } from "@/lib/product-links";

const DESCRIPTION_LIMIT = 1000;

type ToolDetailViewProps = {
  tool: AcalysTool;
  listCollapsed: boolean;
  onToggleList: () => void;
  onChange: (updates: Partial<AcalysTool>) => void;
  onPublish: () => void;
  onDelete: () => void;
};

export function ToolDetailView({
  tool,
  listCollapsed,
  onToggleList,
  onChange,
  onPublish,
  onDelete,
}: ToolDetailViewProps) {
  const [copied, setCopied] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const moreRef = useDismiss(showMore, () => setShowMore(false));

  const type = toolTypeDef(tool.apiType);
  const TypeIcon = type.icon;

  const copyId = () => {
    navigator.clipboard?.writeText(tool.id);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex h-full w-full min-w-0 flex-col overflow-hidden bg-neutral-900">
      <div className="flex min-h-[52px] shrink-0 items-center justify-between gap-4 border-b border-zinc-800 px-3 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            aria-label={listCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            onClick={onToggleList}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-blue-100/10 bg-neutral-900 text-white/50 shadow-sm transition-colors hover:bg-zinc-800 hover:text-white"
          >
            <SidebarCollapseIcon className={cn("h-4 w-4", listCollapsed && "rotate-180")} />
          </button>

          <span
            className={cn(
              "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border text-white",
              type.badge,
            )}
          >
            <TypeIcon className="h-4 w-4" />
          </span>

          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-sm font-semibold text-white">{tool.name}</h1>
              <span className="shrink-0 rounded-md bg-white/10 px-1.5 py-0.5 text-[11px] text-white/60">
                {tool.apiType}
              </span>
              <button
                type="button"
                aria-label={`Tool versions: ${tool.version} is current`}
                className={cn(
                  "flex shrink-0 cursor-pointer items-center gap-0.5 rounded-md border px-1 py-0.5 font-mono text-[10px] font-medium leading-[10px] transition-colors",
                  tool.draft
                    ? "border-amber-500/40 text-amber-400 hover:bg-amber-500/10"
                    : "border-teal-500/40 text-teal-500 hover:bg-teal-500/10",
                )}
              >
                {tool.draft ? "Draft" : tool.version}
                <ChevronDown className="h-2.5 w-2.5" />
              </button>
            </div>
            <div className="mt-0.5 flex items-center gap-2">
              <button
                type="button"
                aria-label={`Copy ${tool.id}`}
                onClick={copyId}
                className="flex cursor-pointer items-center gap-1 font-mono text-[11px] text-white/30 transition-colors hover:text-white/60"
              >
                <span className="max-w-[240px] truncate">{tool.id}</span>
                {copied ? (
                  <Check className="h-3 w-3 text-teal-400" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
              </button>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            aria-label="Open Composer"
            className="flex cursor-pointer items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
          >
            <ComposerIcon className="text-teal-400" />
            Composer
          </button>

          <a
            href={acalysDocsUrl("/tools")}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs leading-4 text-white/40 transition-colors hover:bg-white/10 hover:text-white/60"
          >
            Docs
            <ArrowUpRight className="h-3 w-3 opacity-50" />
          </a>

          <button
            type="button"
            aria-label="Code"
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md border border-zinc-800 bg-zinc-900/60 text-white/70 transition-colors hover:bg-zinc-800 hover:text-white"
          >
            <Code2 className="h-4 w-4" />
          </button>

          <div className="flex items-stretch">
            <button
              type="button"
              onClick={onPublish}
              disabled={!tool.draft}
              className={cn(
                "flex items-center gap-1.5 rounded-l-md px-3 py-1.5 text-sm font-semibold text-white transition-colors",
                tool.draft
                  ? "cursor-pointer bg-amber-500 hover:bg-amber-400"
                  : "cursor-default bg-teal-600",
              )}
            >
              <Check className="h-4 w-4" />
              {tool.draft ? "Publish" : "Published"}
            </button>
            <button
              type="button"
              aria-label="Publish options"
              className={cn(
                "flex cursor-pointer items-center rounded-r-md border-l px-1.5 text-white transition-colors",
                tool.draft
                  ? "border-amber-600/60 bg-amber-500 hover:bg-amber-400"
                  : "border-teal-700/60 bg-teal-600 hover:bg-teal-500",
              )}
            >
              <ChevronDown className="h-4 w-4" />
            </button>
          </div>

          <div ref={moreRef} className="relative">
            <button
              type="button"
              aria-label="More actions"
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
                  className="w-full cursor-pointer px-3 py-2 text-left text-sm text-white transition-colors hover:bg-zinc-800"
                >
                  Duplicate
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowMore(false);
                    onDelete();
                  }}
                  className="w-full cursor-pointer px-3 py-2 text-left text-sm text-red-400 transition-colors hover:bg-zinc-800"
                >
                  Delete
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="hide-scrollbar flex-1 overflow-y-auto">
        {/* Wide enough that the cards don't sit in a sea of empty space. */}
        <div className="mx-auto w-full max-w-[1120px] space-y-4 px-8 py-6">
          {hasOwnSettingsCard(tool.apiType) ? null : (
          <ToolCard
            title="Tool Settings"
            description="Configure the basic settings for this tool"
          >
            <div className="space-y-4">
              <div>
                <label htmlFor="tool-name" className="mb-1.5 block text-sm font-medium text-white">
                  Tool Name
                </label>
                <input
                  id="tool-name"
                  value={tool.name}
                  onChange={(e) => onChange({ name: e.target.value })}
                  placeholder="Enter a name for the tool"
                  className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-700 focus:border-teal-500/60"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label htmlFor="tool-description" className="block text-sm font-medium text-white">
                    Description
                  </label>
                  <span className="font-mono text-[11px] text-white/30">
                    {tool.description.length}/{DESCRIPTION_LIMIT}
                  </span>
                </div>
                <textarea
                  id="tool-description"
                  rows={4}
                  maxLength={DESCRIPTION_LIMIT}
                  value={tool.description}
                  onChange={(e) => onChange({ description: e.target.value })}
                  placeholder="Describe the tool in a few sentences"
                  className="w-full resize-y rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm leading-6 text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-700 focus:border-teal-500/60"
                />
              </div>

              {/* Async / Strict sit with the basic settings, not in their own card. */}
              {hasExecutionOptions(tool.apiType) ? (
                <OptionsFields tool={tool} onChange={onChange} />
              ) : null}
            </div>
          </ToolCard>
          )}

          {/* Whatever this tool type adds between Settings and Messages. */}
          <ToolTypeSections tool={tool} onChange={onChange} />

          <MessagesCard tool={tool} onChange={onChange} />
        </div>
      </div>
    </div>
  );
}

