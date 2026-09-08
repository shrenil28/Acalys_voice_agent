"use client";

import { useState } from "react";
import { Check, Loader2, X } from "lucide-react";
import { ToolChangeList } from "./ToolChangeList";
import type { ToolDraftDiff } from "@/lib/api/tools";

/**
 * Review-then-publish for a Tool.
 *
 * The diff is loaded when the dialog opens, so what the user reads is what the server currently
 * holds for them, not a client-side guess assembled from editor state. Name and description are
 * optional annotations on the version being created; leaving both empty is the same as Quick
 * Publish, which skips this dialog entirely.
 */

type ToolPublishDialogProps = {
  open: boolean;
  toolName: string;
  /**
   * The review, fetched by the owner when the dialog is opened. Passed in rather than fetched
   * here so that opening the dialog and loading what it shows are one action: a dialog that
   * rendered first and fetched afterwards would briefly offer Publish with no changes on screen.
   */
  diff: ToolDraftDiff | null;
  loading: boolean;
  onClose: () => void;
  onPublish: (metadata: { name?: string; description?: string }) => Promise<boolean>;
};

export function ToolPublishDialog({ open, toolName, diff, loading, onClose, onPublish }: ToolPublishDialogProps) {
  const [publishing, setPublishing] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");

  if (!open) return null;

  const nextLabel = diff?.baseVersion ? `v${diff.baseVersion.versionNumber + 1}` : "v1";
  // The server decides no-ops authoritatively; this only avoids inviting an obviously empty publish.
  const nothingToPublish = diff !== null && diff.changes.length === 0;

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4">
      <div className="flex max-h-[80vh] w-[520px] flex-col overflow-hidden rounded-xl border border-zinc-800 bg-neutral-900 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-800 px-4 py-3">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-white">Publish {toolName}</h2>
            <p className="mt-0.5 text-[11px] text-white/40">
              Creates {nextLabel}. Calls that start after this use it; calls already running do not change.
            </p>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={() => {
              setName("");
              setDescription("");
              onClose();
            }}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="hide-scrollbar flex-1 overflow-y-auto px-4 py-3">
          <label className="block text-[11px] font-medium text-white/60" htmlFor="tool-version-name">
            Version name <span className="text-white/30">(optional)</span>
          </label>
          <input
            id="tool-version-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={120}
            placeholder={`Version ${nextLabel.slice(1)}`}
            className="mt-1 w-full rounded-md border border-zinc-800 bg-black/30 px-2.5 py-1.5 text-sm text-white outline-none transition-colors placeholder:text-white/25 focus:border-teal-500/50"
          />

          <label className="mt-3 block text-[11px] font-medium text-white/60" htmlFor="tool-version-description">
            What changed <span className="text-white/30">(optional)</span>
          </label>
          <textarea
            id="tool-version-description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            maxLength={4000}
            rows={3}
            className="mt-1 w-full resize-none rounded-md border border-zinc-800 bg-black/30 px-2.5 py-1.5 text-sm text-white outline-none transition-colors focus:border-teal-500/50"
          />

          <p className="mt-4 text-[11px] font-medium text-white/60">
            {diff?.baseVersion ? `Changes since ${diff.baseVersion.label}` : "Contents of the first version"}
          </p>
          <div className="mt-1.5 rounded-md border border-zinc-800 bg-black/30 p-2.5">
            {loading ? (
              <p className="flex items-center gap-2 text-[11px] text-white/40">
                <Loader2 className="h-3 w-3 animate-spin" />
                Loading changes…
              </p>
            ) : diff === null ? (
              <p className="text-[11px] text-white/40">Changes could not be loaded.</p>
            ) : (
              <ToolChangeList
                changes={diff.changes}
                emptyLabel="Nothing has changed since the current version, so publishing would not create one."
              />
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-zinc-800 px-4 py-3">
          <button
            type="button"
            onClick={() => {
              setName("");
              setDescription("");
              onClose();
            }}
            className="cursor-pointer rounded-md border border-zinc-800 bg-black/30 px-3 py-1.5 text-sm text-white transition-colors hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={publishing || loading || nothingToPublish}
            onClick={async () => {
              setPublishing(true);
              const published = await onPublish({ name, description });
              setPublishing(false);
              if (!published) return;
              setName("");
              setDescription("");
              onClose();
            }}
            className="flex cursor-pointer items-center gap-1.5 rounded-md bg-teal-600 px-3 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {publishing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
            {publishing ? "Publishing…" : `Publish ${nextLabel}`}
          </button>
        </div>
      </div>
    </div>
  );
}
