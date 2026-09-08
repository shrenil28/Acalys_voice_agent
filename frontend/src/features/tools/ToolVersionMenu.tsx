"use client";

import { useCallback, useState } from "react";
import { Check, ChevronDown, Download, History, Loader2, RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";
import { useDismiss } from "../assistants/panel-primitives";
import { ToolChangeList } from "./ToolChangeList";
import type { ToolConfigurationChange, ToolVersion } from "@/lib/api/tools";

/**
 * The Tool editor's version pill and its history menu.
 *
 * "Current" is the one published version calls resolve through, and it is derived from the
 * server's `current` flag rather than from position in the list -- ordering is a presentation
 * choice, but which version is live is not something the client may infer.
 *
 * Restore deliberately does not publish. It loads a historical configuration into this user's
 * own draft, leaving Current where it is until they publish, so opening history can never change
 * what live calls are running.
 */

type ToolVersionMenuProps = {
  label: string;
  hasDraft: boolean;
  onLoadVersions: () => Promise<ToolVersion[]>;
  onLoadChanges: (versionId: string) => Promise<{ changes: ToolConfigurationChange[]; baseLabel: string } | null>;
  onRestore: (versionId: string) => Promise<boolean>;
  onExport: (versionId: string, label: string) => Promise<boolean>;
};

function publishedAt(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

export function ToolVersionMenu({
  label,
  hasDraft,
  onLoadVersions,
  onLoadChanges,
  onRestore,
  onExport,
}: ToolVersionMenuProps) {
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState<ToolVersion[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyVersionId, setBusyVersionId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [changes, setChanges] = useState<{ versionId: string; baseLabel: string; changes: ToolConfigurationChange[] } | null>(null);
  const ref = useDismiss(open, () => setOpen(false));

  /**
   * History is fetched when the menu is opened, not when the editor mounts: most sessions never
   * look at history, and a Tool with a long one should not slow down every page load.
   *
   * Refetched on every open rather than cached, because a teammate may have published since the
   * menu was last closed and a stale "Current" marker would be actively misleading.
   */
  const toggle = useCallback(() => {
    setOpen((wasOpen) => {
      if (wasOpen) return false;
      setExpanded(null);
      setLoading(true);
      void onLoadVersions()
        .then((rows) => setVersions(rows))
        .finally(() => setLoading(false));
      return true;
    });
  }, [onLoadVersions]);

  const viewChanges = useCallback(async (versionId: string) => {
    if (expanded === versionId) {
      setExpanded(null);
      return;
    }
    setExpanded(versionId);
    if (changes?.versionId === versionId) return;
    setBusyVersionId(versionId);
    const loaded = await onLoadChanges(versionId);
    setBusyVersionId(null);
    if (loaded) setChanges({ versionId, baseLabel: loaded.baseLabel, changes: loaded.changes });
    else setChanges(null);
  }, [expanded, changes, onLoadChanges]);

  const restore = useCallback(async (versionId: string) => {
    setBusyVersionId(versionId);
    const restored = await onRestore(versionId);
    setBusyVersionId(null);
    if (restored) setOpen(false);
  }, [onRestore]);

  const exportVersion = useCallback(async (versionId: string, versionLabel: string) => {
    setBusyVersionId(versionId);
    await onExport(versionId, versionLabel);
    setBusyVersionId(null);
  }, [onExport]);

  return (
    <div ref={ref} className="relative inline-flex items-center">
      <button
        type="button"
        aria-label={hasDraft ? "Tool versions: unpublished draft" : `Tool versions: ${label} is current`}
        aria-expanded={open}
        onClick={toggle}
        className={cn(
          "flex shrink-0 cursor-pointer items-center gap-0.5 rounded-md border px-1 py-0.5 font-mono text-[10px] font-medium leading-[10px] transition-colors",
          hasDraft
            ? "border-amber-500/40 text-amber-400 hover:bg-amber-500/10"
            : "border-teal-500/40 text-teal-500 hover:bg-teal-500/10",
        )}
      >
        {hasDraft ? "Draft" : label}
        <ChevronDown className="h-2.5 w-2.5" />
      </button>

      {open ? (
        <div className="absolute left-0 top-full z-[70] mt-2 w-[420px] rounded-xl border border-zinc-800 bg-neutral-900 shadow-2xl">
          <p className="flex items-center gap-2 border-b border-zinc-800 px-4 py-2.5 text-sm font-semibold text-white">
            <History className="h-3.5 w-3.5 text-white/40" />
            Versions
            {versions ? <span className="text-xs font-normal text-white/40">{versions.length}</span> : null}
          </p>

          {hasDraft ? (
            <p className="border-b border-zinc-800 bg-amber-500/5 px-4 py-2 text-[11px] text-amber-400/90">
              You have unpublished changes. Publishing creates the next version.
            </p>
          ) : null}

          <div className="hide-scrollbar max-h-[320px] overflow-y-auto">
            {loading ? (
              <p className="flex items-center gap-2 px-4 py-4 text-xs text-white/40">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Loading history…
              </p>
            ) : null}

            {!loading && versions?.length === 0 ? (
              <p className="px-4 py-4 text-xs text-white/40">
                This Tool has never been published. Publishing creates v1.
              </p>
            ) : null}

            {versions?.map((version) => (
              <div key={version.id} className="border-b border-zinc-800/70 px-4 py-3 last:border-b-0">
                <div className="flex items-center gap-2">
                  <span className="rounded border border-teal-500/40 px-1.5 py-0.5 font-mono text-[10px] text-teal-400">
                    {version.label}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold text-white">{version.name}</span>
                  {version.current ? (
                    <span className="flex shrink-0 items-center gap-1 rounded border border-teal-500/40 px-1.5 py-0.5 text-[11px] text-teal-400">
                      <Check className="h-3 w-3" />
                      Current
                    </span>
                  ) : null}
                </div>
                {version.description ? (
                  <p className="mt-1 line-clamp-2 text-xs text-white/50">{version.description}</p>
                ) : null}
                <p className="mt-1 text-[11px] text-white/40">{publishedAt(version.publishedAt)}</p>

                <div className="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void viewChanges(version.id)}
                    disabled={version.versionNumber === 1}
                    title={version.versionNumber === 1 ? "The first version has nothing before it to compare against." : undefined}
                    className="cursor-pointer rounded-md border border-zinc-800 bg-black/30 px-2 py-1 text-[11px] text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {expanded === version.id ? "Hide Changes" : "View Changes"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void restore(version.id)}
                    disabled={busyVersionId === version.id}
                    className="flex cursor-pointer items-center gap-1 rounded-md border border-zinc-800 bg-black/30 px-2 py-1 text-[11px] text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Restore
                  </button>
                  <button
                    type="button"
                    aria-label={`Export ${version.label}`}
                    onClick={() => void exportVersion(version.id, version.label)}
                    disabled={busyVersionId === version.id}
                    className="flex cursor-pointer items-center gap-1 rounded-md border border-zinc-800 bg-black/30 px-2 py-1 text-[11px] text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Download className="h-3 w-3" />
                    Export
                  </button>
                </div>

                {expanded === version.id ? (
                  <div className="mt-2 rounded-md border border-zinc-800 bg-black/30 p-2">
                    {busyVersionId === version.id ? (
                      <p className="flex items-center gap-2 text-[11px] text-white/40">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        Loading changes…
                      </p>
                    ) : changes?.versionId === version.id ? (
                      <>
                        <p className="mb-1.5 text-[11px] text-white/40">
                          Changed from {changes.baseLabel}
                        </p>
                        <ToolChangeList changes={changes.changes} />
                      </>
                    ) : (
                      <p className="text-[11px] text-white/40">Changes are unavailable for this version.</p>
                    )}
                  </div>
                ) : null}
              </div>
            ))}
          </div>

          <p className="border-t border-zinc-800 px-4 py-2 text-[11px] text-white/40">
            Restoring loads a version into your draft. It does not change which version calls use
            until you publish.
          </p>
        </div>
      ) : null}
    </div>
  );
}
