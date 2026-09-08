"use client";

/**
 * Resources → Files.
 *
 * Backed by the dashboard API rather than by browser storage: PostgreSQL owns the list, and
 * a reload shows what the server has. The page is still the two states around that list --
 * the drop target when nothing has been uploaded, and the table once something has -- plus
 * the states asynchronous ingestion adds: a file still being sent, one the server is
 * processing, and one that failed and can be retried.
 */

import { useRef, useState } from "react";
import {
  AlertTriangle, ArrowUpRight, BookText, CirclePlus, Download, FilePlus2,
  RefreshCw, Trash2, UploadCloud, X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { ComposerPanel } from "./ComposerPanel";
import { LogsDataTable, type LogColumn } from "../logs/LogsDataTable";
import { formatLogTime } from "../logs/log-cells";
import { useFiles } from "@/features/files/use-files";
import { filesApi } from "@/lib/api/files";
import {
  FILE_STATUS_LABELS, fileErrorHint, fileKind, formatBytes,
  type AcalysFile, type AcalysFileStatus,
} from "@/types/acalys-file";
import { acalysDocsUrl } from "@/lib/product-links";

const DOCS_URL = acalysDocsUrl("/knowledge-base");

/** Status pill tones, drawn from the palette the rest of the dashboard already uses. */
const STATUS_TONE: Record<AcalysFileStatus, string> = {
  awaiting_upload: "bg-white/[0.07] text-white/60",
  uploaded: "bg-sky-500/10 text-sky-300",
  processing: "bg-sky-500/10 text-sky-300",
  ready: "bg-teal-500/10 text-teal-300",
  failed: "bg-rose-500/10 text-rose-300",
  deleting: "bg-white/[0.07] text-white/50",
  deleted: "bg-white/[0.07] text-white/50",
};

export function FilesView() {
  const {
    files, pending, hydrated, error, working,
    addFiles, dismissPending, deleteFile, retryFile, clearError,
  } = useFiles();
  const [composerOpen, setComposerOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const take = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    void addFiles(Array.from(list));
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
      width: 300,
      sortValue: (row) => row.name,
      render: (row) => (
        <span className="block min-w-0 max-w-full truncate text-sm text-white" title={row.name}>
          {row.name}
        </span>
      ),
    },
    {
      key: "Status",
      width: 200,
      sortValue: (row) => row.status,
      render: (row) => (
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "inline-block shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium",
              STATUS_TONE[row.status],
            )}
          >
            {FILE_STATUS_LABELS[row.status]}
          </span>
          {row.status === "failed" ? (
            // The reason travels with the badge. A failed row that does not say why sends
            // the user to a log they cannot read.
            <span className="min-w-0 truncate text-xs text-white/40" title={fileErrorHint(row)}>
              {fileErrorHint(row)}
            </span>
          ) : null}
          {row.status === "ready" && row.chunkCount !== null ? (
            <span className="shrink-0 text-xs text-white/30">{row.chunkCount} chunks</span>
          ) : null}
        </span>
      ),
    },
    {
      key: "Type",
      width: 100,
      render: (row) => (
        <span className="inline-block rounded-full bg-white/[0.07] px-2 py-0.5 font-mono text-[11px] text-white/70">
          {fileKind(row)}
        </span>
      ),
    },
    {
      key: "Size",
      width: 100,
      sortValue: (row) => row.sizeBytes ?? 0,
      render: (row) => <span className="block text-sm tabular-nums text-white/70">{formatBytes(row.sizeBytes)}</span>,
    },
    {
      key: "Uploaded",
      width: 180,
      sortValue: (row) => Date.parse(row.uploadedAt ?? row.createdAt),
      render: (row) => (
        <span className="block truncate text-sm text-white/80">
          {formatLogTime(row.uploadedAt ?? row.createdAt)}
        </span>
      ),
    },
  ];

  const actionsColumn: LogColumn<AcalysFile> = {
    key: "Actions",
    width: 130,
    align: "right",
    render: (row) => (
      <span className="flex justify-end gap-1">
        {row.status === "failed" ? (
          <button
            type="button"
            aria-label={`Retry ingestion for ${row.name}`}
            disabled={working}
            onClick={() => void retryFile(row).catch(() => {})}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-sky-500/10 hover:text-sky-300 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        ) : null}
        {row.status === "ready" || row.status === "uploaded" || row.status === "processing" ? (
          <a
            href={filesApi.downloadUrl(row)}
            aria-label={`Download ${row.name}`}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-white/10 hover:text-white/70"
          >
            <Download className="h-3.5 w-3.5" />
          </a>
        ) : null}
        <button
          type="button"
          aria-label={`Delete ${row.name}`}
          disabled={working}
          onClick={() => void deleteFile(row).catch(() => {})}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </span>
    ),
  };

  const hasRows = files.length > 0 || pending.length > 0;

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

        {error ? (
          <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-rose-500/20 bg-rose-500/[0.07] px-4 py-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-300" />
            <span className="min-w-0 flex-1 truncate text-sm text-rose-200">{error}</span>
            <button
              type="button"
              aria-label="Dismiss error"
              onClick={clearError}
              className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-rose-300/70 transition-colors hover:bg-rose-500/10 hover:text-rose-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}

        {/* Files still being sent have no server row yet, so they get their own strip. */}
        {pending.length > 0 ? (
          <div className="shrink-0 border-b border-zinc-800">
            {pending.map((upload) => (
              <div key={upload.clientId} className="flex items-center gap-2 px-4 py-2">
                <span className="min-w-0 flex-1 truncate text-sm text-white/70">{upload.name}</span>
                <span className="shrink-0 text-xs tabular-nums text-white/30">{formatBytes(upload.sizeBytes)}</span>
                {upload.error ? (
                  <>
                    <span className="max-w-[40%] shrink-0 truncate text-xs text-rose-300" title={upload.error}>
                      {upload.error}
                    </span>
                    <button
                      type="button"
                      aria-label={`Dismiss ${upload.name}`}
                      onClick={() => dismissPending(upload.clientId)}
                      className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-white/10 hover:text-white/70"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </>
                ) : (
                  <span className="shrink-0 rounded-full bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-300">
                    Uploading
                  </span>
                )}
              </div>
            ))}
          </div>
        ) : null}

        {/* Nothing renders until the first load settles, so the empty state can't flash. */}
        {!hydrated ? (
          <div className="grow" />
        ) : !hasRows ? (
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
