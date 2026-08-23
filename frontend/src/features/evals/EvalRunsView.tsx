"use client";

/** `/evals/runs` — every evaluation run, newest first. */

import { useMemo, useState } from "react";
import { Eye, Trash2 } from "lucide-react";
import { LogsDataTable, type LogColumn } from "../logs/LogsDataTable";
import { formatLogTime } from "../logs/log-cells";
import { useEvals, type EvalRun } from "@/features/evals/use-evals";
import { EvalsHeader, EvalsSearch, EvalsTabs } from "./EvalsChrome";
import { EvalRunDetailsPanel, RunStatusChip, formatRunDuration } from "./EvalRunDetailsPanel";

export function EvalRunsView() {
  const { runs, hydrated, deleteRun } = useEvals();
  const [query, setQuery] = useState("");
  /** Run whose details panel is open. */
  const [openRunId, setOpenRunId] = useState<string | null>(null);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return runs;
    return runs.filter(
      (run) => run.evalName.toLowerCase().includes(needle) || run.targetName.toLowerCase().includes(needle),
    );
  }, [runs, query]);

  const columns: LogColumn<EvalRun>[] = [
    {
      key: "Eval Name",
      width: 190,
      sortValue: (row) => row.evalName,
      render: (row) => <span className="block truncate text-sm font-medium text-white">{row.evalName}</span>,
    },
    {
      key: "Assistant Name",
      width: 200,
      sortValue: (row) => row.targetName,
      render: (row) => <span className="block truncate text-sm text-white/80">{row.targetName}</span>,
    },
    { key: "Status", width: 130, render: (row) => <RunStatusChip status={row.status} /> },
    {
      key: "Duration",
      width: 120,
      sortValue: (row) => row.durationMs,
      render: (row) => (
        <span className="block font-mono text-sm tabular-nums text-white/80">{formatRunDuration(row)}</span>
      ),
    },
    {
      key: "Total Turns",
      width: 130,
      sortValue: (row) => row.totalTurns,
      render: (row) => (
        <span className="block font-mono text-sm tabular-nums text-white/80">{row.totalTurns}</span>
      ),
    },
    {
      key: "Eval Turns",
      width: 130,
      sortValue: (row) => row.evalTurns,
      render: (row) => (
        <span className="block font-mono text-sm tabular-nums text-white/80">{row.evalTurns}</span>
      ),
    },
    {
      key: "Run At",
      width: 175,
      sortValue: (row) => Date.parse(row.runAt),
      render: (row) => <span className="block truncate text-sm text-white/80">{formatLogTime(row.runAt)}</span>,
    },
  ];

  const actionsColumn: LogColumn<EvalRun> = {
    key: "Actions",
    width: 210,
    align: "right",
    render: (row) => (
      <span className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => setOpenRunId(row.id)}
          className="flex h-8 flex-1 cursor-pointer items-center justify-center gap-2 rounded-md border border-zinc-800 text-sm text-white/80 transition-colors hover:bg-zinc-800 hover:text-white"
        >
          <Eye className="h-3.5 w-3.5" />
          View Details
        </button>
        <button
          type="button"
          aria-label={`Delete run of ${row.evalName}`}
          onClick={() => deleteRun(row.id)}
          className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </span>
    ),
  };

  const openRun = runs.find((run) => run.id === openRunId) ?? null;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <EvalsHeader title="Evaluation Runs" showCreate={false} />
      <EvalsTabs active="runs" />
      <EvalsSearch value={query} onChange={setQuery} placeholder="Search runs by eval or assistant name..." />

      {!hydrated ? (
        <div className="flex-1" />
      ) : (
        <LogsDataTable
          rows={rows}
          columns={columns}
          visibleKeys={columns.map((c) => c.key)}
          rowKey={(row) => row.id}
          defaultSort={{ key: "Run At", dir: "desc" }}
          trailingColumn={actionsColumn}
          empty={{ title: "No evaluation runs yet. Run an evaluation to see results here.", icon: false }}
        />
      )}

      {openRun ? <EvalRunDetailsPanel run={openRun} onClose={() => setOpenRunId(null)} /> : null}
    </div>
  );
}
