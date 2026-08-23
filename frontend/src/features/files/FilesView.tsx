"use client";

/**
 * Resources → Files.
 *
 * Uploads land in the store as metadata only (see `acalys-file.ts`), so the
 * page is the two states around that list: the drop target when nothing has
 * been uploaded, and the table once something has. Both accept drag-and-drop.
 */

import { useRef, useState } from "react";
import { ArrowUpRight, BookText, CirclePlus, FilePlus2, Trash2, UploadCloud } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { ComposerPanel } from "./ComposerPanel";
import { LogsDataTable, type LogColumn } from "../logs/LogsDataTable";
import { formatLogTime } from "../logs/log-cells";
import { useFiles } from "@/features/files/use-files";
import { fileKind, formatBytes, type AcalysFile } from "@/types/acalys-file";
import { acalysDocsUrl } from "@/lib/product-links";

const DOCS_URL = acalysDocsUrl("/knowledge-base");

export function FilesView() {
  const { files, hydrated, addFiles, deleteFile } = useFiles();
  const [composerOpen, setComposerOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const take = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    addFiles(
      Array.from(list).map((file) => ({
        name: file.name,
        size: file.size,
        mimeType: file.type || "application/octet-stream",
      })),
    );
  };

  /** Drag handlers are shared by both states, so a drop works either way. */
  const dropProps = {
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault();
      setDragging(true);
    },
    onDragLeave: (e: React.DragEvent) => {
      // Ignore the flicker from crossing a child element's boundary.
      if (e.currentTarget.contains(e.relatedTarget as Node)) return;
      setDragging(false);
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setDragging(false);
      take(e.dataTransfer.files);
    },
  };

  const columns: LogColumn<AcalysFile>[] = [
    {
      key: "Name",
      width: 320,
      sortValue: (row) => row.name,
      render: (row) => (
        <span className="block min-w-0 max-w-full truncate text-sm text-white" title={row.name}>
          {row.name}
        </span>
      ),
    },
    {
      key: "Type",
      width: 110,
      render: (row) => (
        <span className="inline-block rounded-full bg-white/[0.07] px-2 py-0.5 font-mono text-[11px] text-white/70">
          {fileKind(row)}
        </span>
      ),
    },
    {
      key: "Size",
      width: 110,
      sortValue: (row) => row.size,
      render: (row) => <span className="block text-sm tabular-nums text-white/70">{formatBytes(row.size)}</span>,
    },
    {
      key: "Uploaded",
      width: 190,
      sortValue: (row) => Date.parse(row.uploadedAt),
      render: (row) => <span className="block truncate text-sm text-white/80">{formatLogTime(row.uploadedAt)}</span>,
    },
  ];

  const actionsColumn: LogColumn<AcalysFile> = {
    key: "Actions",
    width: 90,
    align: "right",
    render: (row) => (
      <span className="flex justify-end">
        <button
          type="button"
          aria-label={`Delete ${row.name}`}
          onClick={() => deleteFile(row.id)}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </span>
    ),
  };

  return (
    <div className="flex h-full w-full overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-zinc-800 px-4">
          <h1 className="font-semibold">Files</h1>

          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              aria-pressed={composerOpen}
              onClick={() => setComposerOpen((v) => !v)}
              className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
            >
              <span className="relative flex h-5 w-5 items-center justify-center">
                <span
                  aria-hidden
                  className="absolute h-[18px] w-[18px] rounded-full bg-[radial-gradient(circle,rgba(83,185,171,0.6)_0%,rgba(83,185,171,0.3)_45%,rgba(0,0,0,0)_75%)] opacity-70 blur-sm"
                />
                <ComposerIcon className="relative z-10 h-3.5 w-3.5 rotate-45 text-teal-400" />
              </span>
              Composer
            </button>

            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
            >
              <UploadCloud className="h-4 w-4" />
              Upload File
            </button>

            <a
              href={DOCS_URL}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1 rounded-md px-2 py-1 text-sm text-white/40 transition-colors hover:bg-white/10 hover:text-white/60"
            >
              Docs
              <ArrowUpRight className="h-3 w-3 opacity-50" />
            </a>
          </div>
        </div>

        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            take(e.target.files);
            // Reset so re-picking the same file still fires a change.
            e.target.value = "";
          }}
        />

        {/* Nothing renders until storage is read, so the empty state can't flash. */}
        {!hydrated ? (
          <div className="grow" />
        ) : files.length === 0 ? (
          <div {...dropProps} className="flex w-full grow items-center justify-center p-6">
            <div className="w-[330px] text-left">
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                className={cn(
                  "flex h-[130px] w-full cursor-pointer flex-col items-center justify-center gap-3 rounded-lg border border-dashed px-6 text-center transition-colors",
                  dragging
                    ? "border-teal-500/70 bg-teal-500/5"
                    : "border-zinc-700 hover:border-zinc-600 hover:bg-white/[0.02]",
                )}
              >
                <FilePlus2 className="h-7 w-7 text-white/40" />
                <span className="text-sm leading-5 text-white/40">
                  Drag and drop a file here or click to select file locally.
                </span>
              </button>

              <h2 className="mt-6 text-xl font-semibold text-white">Files</h2>
              <p className="mt-1 text-sm text-white/40">No files uploaded yet</p>

              <p className="mt-4 text-sm leading-6 text-slate-300">
                Files allow assistants to search information in your documents.
              </p>

              <div className="mt-5 flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => inputRef.current?.click()}
                  className="flex h-10 flex-1 cursor-pointer items-center justify-center gap-2 rounded-md bg-teal-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-teal-500"
                >
                  Choose File
                  <CirclePlus className="h-4 w-4" />
                </button>
                <a
                  href={DOCS_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="flex h-10 cursor-pointer items-center gap-2 rounded-md bg-zinc-800 px-4 text-sm font-medium text-white transition-colors hover:bg-zinc-700"
                >
                  <BookText className="h-4 w-4" />
                  Docs
                </a>
              </div>
            </div>
          </div>
        ) : (
          <div {...dropProps} className="relative flex min-h-0 grow flex-col">
            <LogsDataTable
              rows={files}
              columns={columns}
              visibleKeys={columns.map((c) => c.key)}
              rowKey={(row) => row.id}
              defaultSort={{ key: "Uploaded", dir: "desc" }}
              trailingColumn={actionsColumn}
              empty={{ title: "No files match this view.", icon: false }}
            />
            {dragging ? (
              <div className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-lg border border-dashed border-teal-500/70 bg-neutral-900/80">
                <span className="text-sm text-white/70">Drop to upload</span>
              </div>
            ) : null}
          </div>
        )}
      </div>

      {composerOpen ? <ComposerPanel onClose={() => setComposerOpen(false)} /> : null}
    </div>
  );
}
