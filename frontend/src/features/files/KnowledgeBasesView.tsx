"use client";

/**
 * Resources → Knowledge Bases.
 *
 * Built in the Files page's own language -- the same 52px header, the same teal primary
 * action, the same `LogsDataTable`, the same empty state shape -- because it is the other
 * half of the same job and should not read as a different product.
 *
 * The chain it exposes is deliberate and matches the backend:
 *
 *     File → Knowledge Base → Query Tool → Assistant
 *
 * so this page manages the first two arrows and says nothing about Assistants. Attaching a
 * Knowledge Base to an Assistant happens on a Query Tool, which is where the binding
 * actually lives.
 */

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle, ArrowUpRight, BookText, CirclePlus, Database,
  RefreshCw, Search, Trash2, X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { LogsDataTable, type LogColumn } from "../logs/LogsDataTable";
import { formatLogTime } from "../logs/log-cells";
import { useKnowledgeBases } from "./use-knowledge-bases";
import { useFiles } from "./use-files";
import { knowledgeBasesApi } from "@/lib/api/knowledge-bases";
import { messageOf } from "@/lib/api/client";
import { formatBytes } from "@/types/acalys-file";
import {
  INDEX_STATUS_LABELS,
  type AcalysKnowledgeBase,
  type AcalysKnowledgeBaseDetail,
  type KnowledgeBaseIndexStatus,
  type KnowledgeBaseQueryResult,
} from "@/types/acalys-knowledge-base";
import { acalysDocsUrl } from "@/lib/product-links";

const DOCS_URL = acalysDocsUrl("/knowledge-base");

const INDEX_TONE: Record<KnowledgeBaseIndexStatus, string> = {
  empty: "bg-white/[0.07] text-white/60",
  stale: "bg-amber-500/10 text-amber-300",
  indexing: "bg-sky-500/10 text-sky-300",
  ready: "bg-teal-500/10 text-teal-300",
  failed: "bg-rose-500/10 text-rose-300",
};

export function KnowledgeBasesView() {
  const {
    bases, hydrated, error, working,
    createBase, replaceFiles, reindex, deleteBase, clearError, reload,
  } = useKnowledgeBases();
  const { files } = useFiles();
  const [creating, setCreating] = useState(false);
  /**
   * The panel selection is an id, not a copy of the row.
   *
   * Holding the row would mean re-syncing it every time the list reloads -- an index that
   * finished while the panel was open would otherwise keep showing "indexing". Deriving it
   * means the panel is always looking at the same object the table is, and a Knowledge Base
   * that is deleted elsewhere simply closes the panel.
   */
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId === null ? null : bases.find((base) => base.id === selectedId) ?? null;

  const columns: LogColumn<AcalysKnowledgeBase>[] = [
    {
      key: "Name",
      width: 260,
      sortValue: (row) => row.name,
      render: (row) => (
        <span className="block min-w-0 max-w-full truncate text-sm text-white" title={row.name}>
          {row.name}
        </span>
      ),
    },
    {
      key: "Index",
      width: 200,
      sortValue: (row) => row.indexStatus,
      render: (row) => (
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "inline-block shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium",
              INDEX_TONE[row.indexStatus],
            )}
          >
            {INDEX_STATUS_LABELS[row.indexStatus]}
          </span>
          {row.indexStatus === "ready" ? (
            <span className="shrink-0 text-xs text-white/30">{row.indexedChunkCount} chunks</span>
          ) : null}
          {row.indexStatus === "failed" && row.indexErrorMessage ? (
            <span className="min-w-0 truncate text-xs text-white/40" title={row.indexErrorMessage}>
              {row.indexErrorMessage}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      key: "Files",
      width: 90,
      sortValue: (row) => row.fileCount,
      render: (row) => <span className="block text-sm tabular-nums text-white/70">{row.fileCount}</span>,
    },
    {
      key: "Description",
      width: 260,
      render: (row) => (
        <span className="block min-w-0 max-w-full truncate text-sm text-white/60" title={row.description}>
          {row.description || "—"}
        </span>
      ),
    },
    {
      key: "Updated",
      width: 180,
      sortValue: (row) => Date.parse(row.updatedAt),
      render: (row) => <span className="block truncate text-sm text-white/80">{formatLogTime(row.updatedAt)}</span>,
    },
  ];

  const actionsColumn: LogColumn<AcalysKnowledgeBase> = {
    key: "Actions",
    width: 100,
    align: "right",
    render: (row) => (
      <span className="flex justify-end gap-1">
        <button
          type="button"
          aria-label={`Reindex ${row.name}`}
          disabled={working || row.fileCount === 0}
          onClick={(event) => {
            event.stopPropagation();
            void reindex(row).catch(() => {});
          }}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-sky-500/10 hover:text-sky-300 disabled:cursor-not-allowed disabled:opacity-30"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", row.indexStatus === "indexing" && "animate-spin")} />
        </button>
        <button
          type="button"
          aria-label={`Delete ${row.name}`}
          disabled={working}
          onClick={(event) => {
            event.stopPropagation();
            void deleteBase(row).catch(() => {});
          }}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-40"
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
          <h1 className="font-semibold">Knowledge Bases</h1>

          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCreating(true)}
              className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
            >
              <CirclePlus className="h-4 w-4" />
              New Knowledge Base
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

        {!hydrated ? (
          <div className="grow" />
        ) : bases.length === 0 ? (
          <div className="flex w-full grow items-center justify-center p-6">
            <div className="w-[330px] text-left">
              <button
                type="button"
                onClick={() => setCreating(true)}
                className="flex h-[130px] w-full cursor-pointer flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-zinc-700 px-6 text-center transition-colors hover:border-zinc-600 hover:bg-white/[0.02]"
              >
                <Database className="h-7 w-7 text-white/40" />
                <span className="text-sm leading-5 text-white/40">
                  Group uploaded files into a searchable knowledge base.
                </span>
              </button>

              <h2 className="mt-6 text-xl font-semibold text-white">Knowledge Bases</h2>
              <p className="mt-1 text-sm text-white/40">No knowledge bases yet</p>

              <p className="mt-4 text-sm leading-6 text-slate-300">
                A knowledge base groups files so a Query Tool can search them. Attach the
                Query Tool to an assistant to let it answer from your documents.
              </p>

              <div className="mt-5 flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setCreating(true)}
                  className="flex h-10 flex-1 cursor-pointer items-center justify-center gap-2 rounded-md bg-teal-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-teal-500"
                >
                  New Knowledge Base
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
          <div className="flex min-h-0 grow flex-col">
            <LogsDataTable
              rows={bases}
              columns={columns}
              visibleKeys={columns.map((c) => c.key)}
              rowKey={(row) => row.id}
              defaultSort={{ key: "Updated", dir: "desc" }}
              trailingColumn={actionsColumn}
              onRowClick={(row) => setSelectedId(row.id)}
              empty={{ title: "No knowledge bases match this view.", icon: false }}
            />
          </div>
        )}
      </div>

      {creating ? (
        <CreateKnowledgeBaseDialog
          working={working}
          onClose={() => setCreating(false)}
          onCreate={async (input) => {
            await createBase(input);
            setCreating(false);
          }}
        />
      ) : null}

      {selected ? (
        <KnowledgeBasePanel
          base={selected}
          allFiles={files}
          working={working}
          onClose={() => setSelectedId(null)}
          onReplaceFiles={async (fileIds) => {
            await replaceFiles(selected, fileIds);
            reload();
          }}
          onReindex={() => reindex(selected).then(() => undefined)}
        />
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Create dialog                                                      */
/* ------------------------------------------------------------------ */

function CreateKnowledgeBaseDialog({
  working,
  onClose,
  onCreate,
}: {
  working: boolean;
  onClose: () => void;
  onCreate: (input: { name: string; description?: string }) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [failure, setFailure] = useState<string | null>(null);

  const submit = async () => {
    if (!name.trim()) return;
    setFailure(null);
    try {
      await onCreate({ name: name.trim(), description: description.trim() });
    } catch (cause) {
      // The dialog keeps its input on failure: a taken name should be editable, not retyped.
      setFailure(messageOf(cause));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" role="dialog" aria-modal="true" aria-label="New Knowledge Base">
      <div className="w-[420px] rounded-lg border border-zinc-800 bg-neutral-900 shadow-2xl">
        <div className="flex h-[52px] items-center gap-2 border-b border-zinc-800 px-4">
          <h2 className="flex-1 font-semibold text-white">New Knowledge Base</h2>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-col gap-4 p-4">
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-white">Name</span>
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void submit(); }}
              maxLength={120}
              placeholder="Support policies"
              className="h-10 rounded-md border border-input bg-background px-3 text-sm text-foreground outline-none transition-colors focus:border-ring"
            />
          </label>

          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-white">Description</span>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={1000}
              rows={3}
              placeholder="What this knowledge base contains."
              className="resize-none rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground outline-none transition-colors focus:border-ring"
            />
          </label>

          {failure ? <p className="text-sm text-rose-300">{failure}</p> : null}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="flex h-9 cursor-pointer items-center rounded-md px-3 text-sm text-white/60 transition-colors hover:bg-white/5 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={working || !name.trim()}
              onClick={() => void submit()}
              className="flex h-9 cursor-pointer items-center gap-2 rounded-md bg-teal-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Create
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Detail panel: membership and query preview                          */
/* ------------------------------------------------------------------ */

function KnowledgeBasePanel({
  base,
  allFiles,
  working,
  onClose,
  onReplaceFiles,
  onReindex,
}: {
  base: AcalysKnowledgeBase;
  allFiles: ReturnType<typeof useFiles>["files"];
  working: boolean;
  onClose: () => void;
  onReplaceFiles: (fileIds: string[]) => Promise<void>;
  onReindex: () => Promise<void>;
}) {
  const [detail, setDetail] = useState<AcalysKnowledgeBaseDetail | null>(null);
  const [membership, setMembership] = useState<string[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<KnowledgeBaseQueryResult | null>(null);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    knowledgeBasesApi.get(base.id, controller.signal).then((row) => {
      if (controller.signal.aborted) return;
      setDetail(row);
      setMembership(row.files.map((file) => file.id));
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setFailure(messageOf(cause));
    });
    return () => controller.abort();
  }, [base.id, base.revision]);

  // Only ready files can be members: the server refuses the rest, so offering them would
  // be an action that always fails.
  const selectable = allFiles.filter((file) => file.status === "ready");
  const current = membership ?? [];
  const dirty = detail !== null && membership !== null
    && JSON.stringify(detail.files.map((file) => file.id)) !== JSON.stringify(membership);

  const toggle = (fileId: string) => {
    setMembership((rows) => {
      const list = rows ?? [];
      return list.includes(fileId) ? list.filter((id) => id !== fileId) : [...list, fileId];
    });
  };

  const save = useCallback(async () => {
    if (membership === null) return;
    setFailure(null);
    try {
      await onReplaceFiles(membership);
    } catch (cause) {
      setFailure(messageOf(cause));
    }
  }, [membership, onReplaceFiles]);

  const runQuery = useCallback(async () => {
    if (!query.trim()) return;
    setSearching(true);
    setFailure(null);
    try {
      setResult(await knowledgeBasesApi.query(base.id, { query: query.trim(), topK: 5 }));
    } catch (cause) {
      setFailure(messageOf(cause));
    } finally {
      setSearching(false);
    }
  }, [base.id, query]);

  return (
    <aside
      aria-label={`Knowledge Base ${base.name}`}
      className="flex h-full w-[460px] shrink-0 flex-col border-l border-zinc-800 bg-neutral-900"
    >
      <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-zinc-800 px-3">
        <Database className="h-4 w-4 shrink-0 text-teal-400" />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-white">{base.name}</h2>
        <button
          type="button"
          aria-label="Close panel"
          onClick={onClose}
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-white/5 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="hide-scrollbar flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
        <div className="flex items-center gap-2">
          <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-medium", INDEX_TONE[base.indexStatus])}>
            {INDEX_STATUS_LABELS[base.indexStatus]}
          </span>
          <span className="text-xs text-white/40">
            {base.indexedChunkCount} chunks · {base.embedding.model}
          </span>
          <button
            type="button"
            disabled={working || base.fileCount === 0}
            onClick={() => void onReindex().catch(() => {})}
            className="ml-auto flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800/50 px-2 text-xs text-white/70 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RefreshCw className={cn("h-3 w-3", base.indexStatus === "indexing" && "animate-spin")} />
            Reindex
          </button>
        </div>

        {failure ? <p className="text-sm text-rose-300">{failure}</p> : null}

        <section className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-medium text-white">Files</h3>
            <span className="text-xs text-white/40">{current.length} selected</span>
            {dirty ? (
              <button
                type="button"
                disabled={working}
                onClick={() => void save()}
                className="ml-auto flex h-7 cursor-pointer items-center rounded-md bg-teal-600 px-2.5 text-xs font-semibold text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Save changes
              </button>
            ) : null}
          </div>

          {selectable.length === 0 ? (
            <p className="text-sm text-white/40">
              No processed files yet. Upload files and wait for them to become ready.
            </p>
          ) : (
            <div className="overflow-hidden rounded-md border border-zinc-800">
              {selectable.map((file) => {
                const checked = current.includes(file.id);
                const member = detail?.files.find((row) => row.id === file.id);
                return (
                  <button
                    key={file.id}
                    type="button"
                    onClick={() => toggle(file.id)}
                    aria-pressed={checked}
                    className="flex w-full items-center gap-2 border-b border-zinc-800 px-3 py-2.5 text-left text-sm text-white transition-colors last:border-b-0 hover:bg-zinc-800"
                  >
                    <span
                      className={cn(
                        "flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[11px]",
                        checked ? "border-teal-500 bg-teal-500 text-black" : "border-zinc-600",
                      )}
                    >
                      {checked ? "✓" : ""}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{file.name}</span>
                    {member?.indexStale && checked ? (
                      <span className="shrink-0 rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300">
                        changed
                      </span>
                    ) : null}
                    <span className="shrink-0 font-mono text-[11px] text-white/40">
                      {formatBytes(file.sizeBytes)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-medium text-white">Test retrieval</h3>
          <p className="text-xs leading-5 text-white/40">
            Runs the same retrieval a Query Tool performs. This is a preview only; it does
            not change the knowledge base.
          </p>
          <div className="flex items-center gap-1.5 rounded-md border border-input bg-background px-2.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void runQuery(); }}
              placeholder="Ask a question"
              aria-label="Test query"
              className="h-9 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
            />
            <button
              type="button"
              disabled={searching || !query.trim()}
              onClick={() => void runQuery()}
              className="h-7 shrink-0 cursor-pointer rounded-md bg-zinc-800 px-2.5 text-xs text-white transition-colors hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {searching ? "Searching" : "Search"}
            </button>
          </div>

          {result ? (
            result.results.length === 0 ? (
              <p className="text-sm text-white/40">
                No matches. {base.indexStatus === "ready" ? "" : "This knowledge base is not indexed yet."}
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {result.results.map((hit) => (
                  <div key={`${hit.fileId}:${hit.chunkIndex}`} className="rounded-md border border-zinc-800 p-2.5">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-xs text-white/70">{hit.fileName}</span>
                      {hit.pageStart !== null ? (
                        <span className="shrink-0 text-[11px] text-white/30">p.{hit.pageStart}</span>
                      ) : null}
                      <span className="shrink-0 font-mono text-[11px] text-teal-300">{hit.score.toFixed(3)}</span>
                    </div>
                    <p className="mt-1.5 line-clamp-4 text-xs leading-5 text-white/50">{hit.content}</p>
                  </div>
                ))}
              </div>
            )
          ) : null}
        </section>
      </div>
    </aside>
  );
}
