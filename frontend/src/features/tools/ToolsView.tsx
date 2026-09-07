"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTools } from "@/features/tools/use-tools";
import { SidebarCollapseIcon, ToolsIcon } from "@/components/dashboard/icons";
import { ToolsListPanel } from "./ToolsListPanel";
import { ToolDetailView } from "./ToolDetailView";
import type { AcalysTool } from "@/types/acalys-tool";

export function ToolsView({ selectedId }: { selectedId?: string }) {
  const router = useRouter();
  const {
    tools, hydrated, error, createTool, updateTool, deleteTool, publishTool,
    listVersions, loadDraftDiff, loadVersionChanges, restoreVersion, discardDraft, exportVersion,
  } = useTools();
  const [query, setQuery] = useState("");
  const [listCollapsed, setListCollapsed] = useState(false);

  const selected = tools.find((t) => t.id === selectedId) ?? null;

  return (
    <div className="relative flex h-full w-full overflow-hidden bg-neutral-900 font-sans text-white">
      {!listCollapsed ? (
        <ToolsListPanel
          tools={tools}
          query={query}
          selectedId={selected?.id ?? null}
          onQueryChange={setQuery}
          onSelect={(id) => router.push(`/tools/${id}`)}
          onCreate={(type) => {
            void createTool(type.name, type.apiType)
              .then((tool) => router.push(`/tools/${tool.id}`))
              .catch(() => { /* The store surfaces the actionable error banner. */ });
          }}
        />
      ) : null}

      {selected ? (
        <ToolDetailView
          tool={selected}
          listCollapsed={listCollapsed}
          onToggleList={() => setListCollapsed((v) => !v)}
          onChange={(updates: Partial<AcalysTool>) => updateTool(selected.id, updates)}
          onPublish={() => { void publishTool(selected.id); }}
          onPublishWithNotes={(metadata) => publishTool(selected.id, metadata)}
          onLoadVersions={() => listVersions(selected.id)}
          onLoadDraftDiff={() => loadDraftDiff(selected.id)}
          onLoadVersionChanges={async (versionId) => {
            const comparison = await loadVersionChanges(selected.id, versionId);
            // The menu shows what a version changed and against which predecessor. Flattening
            // here keeps the presentation component unaware of the comparison envelope.
            return comparison ? { changes: comparison.changes, baseLabel: comparison.baseVersion.label } : null;
          }}
          onRestoreVersion={(versionId) => restoreVersion(selected.id, versionId)}
          onExportVersion={(versionId, label) => exportVersion(selected.id, versionId, label)}
          onDiscardDraft={() => discardDraft(selected.id)}
          onDelete={() => {
            void deleteTool(selected.id).then((deleted) => {
              if (deleted) router.push("/tools");
            });
          }}
        />
      ) : (
        <ToolsOverview
          // Nothing renders until storage is read, so the blurb can't flash.
          visible={hydrated}
          listCollapsed={listCollapsed}
          onToggleList={() => setListCollapsed((v) => !v)}
        />
      )}
      {error ? (
        <div role="alert" className="absolute bottom-4 right-4 z-50 max-w-md rounded-md border border-red-500/40 bg-red-950/95 px-3 py-2 text-sm text-red-100 shadow-xl">
          {error}
        </div>
      ) : null}
    </div>
  );
}

/** Shown until a tool is picked from the list. */
function ToolsOverview({
  visible,
  listCollapsed,
  onToggleList,
}: {
  visible: boolean;
  listCollapsed: boolean;
  onToggleList: () => void;
}) {
  return (
    <div className="flex min-h-0 min-w-0 grow flex-col overflow-hidden bg-neutral-900">
      <div className="flex h-[52px] shrink-0 items-center border-b border-zinc-800 bg-neutral-900 px-3">
        <button
          type="button"
          aria-label={listCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          onClick={onToggleList}
          className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-blue-100/10 bg-neutral-900 text-white/50 shadow-sm transition-colors hover:bg-zinc-800 hover:text-white"
        >
          <SidebarCollapseIcon className={`h-4 w-4 ${listCollapsed ? "rotate-180" : ""}`} />
        </button>
      </div>

      {visible ? (
        <div className="flex w-full grow items-center justify-center">
          <div className="flex w-[330px] items-center justify-center">
            <div className="text-left text-zinc-400">
              <div className="flex">
                <ToolsIcon className="mb-2 h-20 w-20 text-zinc-600" />
              </div>
              <h2 className="text-xl font-medium leading-7 text-white">Tools</h2>
              <p className="mb-4 text-white/40">
                Tools let your assistants take actions during calls — transfer, hang up, hit APIs,
                and more.
              </p>
              <p className="text-white/80">
                Click &quot;Create Tool&quot; in the list to add your first tool.
              </p>
            </div>
          </div>
        </div>
      ) : (
        <div className="grow" />
      )}
    </div>
  );
}
