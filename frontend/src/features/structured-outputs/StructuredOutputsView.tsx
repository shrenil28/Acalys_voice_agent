"use client";

/**
 * The account-wide Structured Outputs page.
 *
 * The create/edit form is the assistant editor's drawer, reused as-is — same extraction
 * methods, same Schema / Advanced settings / Test tabs — so the two entry points can't drift
 * apart. This page adds the list around it: the empty state, the table of saved outputs, and
 * edit/delete.
 *
 * The rows now come from the platform rather than from browser storage, so a definition
 * created here is one a background worker will actually run after a call ends. The columns,
 * the drawer and the empty state are unchanged; only where the data lives is different.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { Flag, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import {
  CreateStructuredOutputDrawer,
  RESULT_FORMATS,
} from "../assistants/tabs/AssistantAnalysisTab";
import { LogsDataTable, type LogColumn } from "../logs/LogsDataTable";
import { formatLogTime } from "../logs/log-cells";
import { useStructuredOutputs } from "@/features/structured-outputs/use-structured-outputs";
import { listAssistants } from "@/lib/api/assistants";
import { structuredOutputToDraft, type StructuredOutput } from "@/lib/api/structured-outputs";
import { MODEL_PROVIDERS } from "../assistants/tabs/AssistantAnalysisTab";

function ResultFormatCell({ format }: { format: string }) {
  const entry = RESULT_FORMATS.find((f) => f.id === format) ?? RESULT_FORMATS[0];
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span aria-hidden className={cn("h-2 w-2 shrink-0 rounded-full", entry.dot)} />
      <span className="truncate text-sm text-white/80">{entry.label}</span>
    </span>
  );
}

function MethodCell({ method }: { method: StructuredOutput["type"] }) {
  return (
    <span
      className={cn(
        "inline-block rounded-full px-2 py-0.5 text-xs",
        method === "ai" ? "bg-teal-500/10 text-teal-300" : "bg-violet-500/10 text-violet-300",
      )}
    >
      {method === "ai" ? "AI extraction" : "Regex"}
    </span>
  );
}

export function StructuredOutputsView() {
  const { outputs, hydrated, loadError, createOutput, updateOutput, deleteOutput } = useStructuredOutputs();
  /** `"new"` opens a blank drawer; an id opens that output for editing. */
  const [drawer, setDrawer] = useState<"new" | string | null>(null);
  const [assistants, setAssistants] = useState<{ id: string; name: string }[]>([]);
  const [rowError, setRowError] = useState<string | null>(null);

  /**
   * The real assistants this organization has, for the drawer's attachment picker.
   *
   * Attaching an output to an assistant is what makes it run, so the picker has to offer
   * assistants that actually exist — an id from a fixture would be refused by the server.
   */
  useEffect(() => {
    const controller = new AbortController();
    listAssistants(controller.signal)
      .then((rows) => setAssistants(rows.map((row) => ({ id: row.id, name: row.name }))))
      .catch(() => {
        // A failed assistant list leaves the picker empty rather than breaking the page: the
        // rest of the drawer still works, and attachment can be added later.
      });
    return () => controller.abort();
  }, []);

  /** Assistant names for the ids an output is attached to. */
  const attachedNames = (ids: string[]): string => {
    if (ids.length === 0) return "Not attached";
    return ids.map((id) => assistants.find((a) => a.id === id)?.name ?? "Unknown").join(", ");
  };

  const editing = typeof drawer === "string" && drawer !== "new"
    ? (outputs.find((output) => output.id === drawer) ?? null)
    : null;

  const columns: LogColumn<StructuredOutput>[] = [
    {
      key: "Name",
      width: 190,
      sortValue: (row) => row.name,
      render: (row) => (
        <button
          type="button"
          onClick={() => setDrawer(row.id)}
          className="block min-w-0 max-w-full cursor-pointer truncate text-left font-mono text-sm text-white transition-colors hover:text-teal-300 hover:underline"
        >
          {row.name}
        </button>
      ),
    },
    {
      key: "Description",
      width: 260,
      render: (row) => (
        <span className="block truncate text-sm text-white/60" title={row.description}>
          {row.description || "-"}
        </span>
      ),
    },
    { key: "Method", width: 130, render: (row) => <MethodCell method={row.type} /> },
    {
      key: "Result Format",
      width: 190,
      render: (row) => <ResultFormatCell format={typeof row.schema.type === "string" ? row.schema.type : "string"} />,
    },
    {
      key: "Assistants",
      width: 200,
      render: (row) => (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="block truncate text-sm text-white/70" title={attachedNames(row.assistantIds)}>
            {attachedNames(row.assistantIds)}
          </span>
          {/* An attachment made here lands in this user's own assistant draft, and only takes
              effect for calls once that assistant is published. Saying so beats showing an
              attachment that no call would honour yet. */}
          {row.hasUnpublishedAssistantChanges ? (
            <span
              title="This attachment is in your unpublished assistant draft. Publish the assistant to apply it to calls."
              className="shrink-0 rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-300"
            >
              Unpublished
            </span>
          ) : null}
        </span>
      ),
    },
    {
      key: "Updated",
      width: 165,
      sortValue: (row) => Date.parse(row.updatedAt),
      render: (row) => <span className="block truncate text-sm text-white/80">{formatLogTime(row.updatedAt)}</span>,
    },
  ];

  const actionsColumn: LogColumn<StructuredOutput> = {
    key: "Actions",
    width: 90,
    align: "right",
    render: (row) => (
      <span className="flex justify-end">
        <button
          type="button"
          aria-label={`Delete ${row.name}`}
          onClick={async () => {
            setRowError(null);
            const failure = await deleteOutput(row.id);
            if (failure && !failure.ok) setRowError(failure.message);
          }}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </span>
    ),
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 px-4">
        <h1 className="font-semibold">Structured Outputs</h1>

        <div className="ml-auto flex items-center gap-2">
          <Link
            href="/"
            aria-label="Open Composer"
            className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
          >
            <span className="relative flex h-5 w-5 items-center justify-center">
              <span
                aria-hidden
                className="absolute h-[18px] w-[18px] rounded-full bg-[radial-gradient(circle,rgba(83,185,171,0.6)_0%,rgba(83,185,171,0.3)_45%,rgba(0,0,0,0)_75%)] opacity-70 blur-sm"
              />
              <ComposerIcon className="relative z-10 h-3.5 w-3.5 rotate-45 text-teal-400" />
            </span>
            Composer
          </Link>
          <button
            type="button"
            onClick={() => setDrawer("new")}
            className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            Create Structured Output
          </button>
        </div>
      </div>

      {loadError || rowError ? (
        <p role="alert" className="shrink-0 border-b border-rose-500/20 bg-rose-500/10 px-4 py-2 text-sm text-rose-200">
          {loadError ?? rowError}
        </p>
      ) : null}

      {/* Nothing renders until the first load settles, so the empty state can't flash. */}
      {!hydrated ? (
        <div className="flex-1" />
      ) : outputs.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-xl bg-white/5">
            <Flag className="h-5 w-5 text-white/50" />
          </span>
          <h2 className="mt-5 text-xl font-semibold text-white">No Structured Outputs yet</h2>
          <p className="mt-2 text-sm text-white/50">
            Create your first structured output to start capturing model results
          </p>
          <button
            type="button"
            onClick={() => setDrawer("new")}
            className="mt-6 flex h-10 cursor-pointer items-center gap-2 rounded-md bg-teal-600 px-4 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            Create Structured Output
          </button>
        </div>
      ) : (
        <LogsDataTable
          rows={outputs}
          columns={columns}
          visibleKeys={columns.map((c) => c.key)}
          rowKey={(row) => row.id}
          defaultSort={{ key: "Updated", dir: "desc" }}
          trailingColumn={actionsColumn}
          empty={{ title: "No structured outputs match this view.", icon: false }}
        />
      )}

      {drawer ? (
        <CreateStructuredOutputDrawer
          assistants={assistants}
          initial={editing ? structuredOutputToDraft(editing, MODEL_PROVIDERS) : undefined}
          title={editing ? "Edit Structured Output" : "Create Structured Output"}
          onSave={(draft, options) => (editing
            ? updateOutput(editing.id, draft, options)
            : createOutput(draft))}
          onClose={() => setDrawer(null)}
        />
      ) : null}
    </div>
  );
}
