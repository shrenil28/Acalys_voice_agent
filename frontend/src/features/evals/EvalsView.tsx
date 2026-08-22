"use client";

/**
 * `/evals` — the evaluations list. Shows the "Test Your AI Agents" pitch until the
 * first evaluation exists, then the table. Creating and opening an evaluation are
 * both routes (`/evals/new`, `/evals/<id>/edit`), not a side panel.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import { LineChart, Play, Plus, Trash2 } from "lucide-react";
import { LogsDataTable, type LogColumn } from "../logs/LogsDataTable";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import { LOG_SQUADS } from "../logs/logs-data";
import { formatLogTime } from "../logs/log-cells";
import { countEvalTurns, useEvals } from "@/features/evals/use-evals";
import type { Evaluation } from "@/types/acalys-eval";
import { EvalsHeader, EvalsSearch, EvalsTabs } from "./EvalsChrome";

/** Name of whichever assistant or squad the evaluation targets. */
export function targetName(evaluation: Evaluation): string {
  if (evaluation.target === "squad") {
    return LOG_SQUADS.find((s) => s.id === evaluation.squadId)?.name ?? "No squad";
  }
  return METRICS_ASSISTANTS.find((a) => a.id === evaluation.assistantId)?.name ?? "No assistant";
}

export function EvalsView() {
  const { evaluations, hydrated, deleteEval, runEval } = useEvals();
  const [query, setQuery] = useState("");

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return evaluations;
    return evaluations.filter(
      (evaluation) =>
        evaluation.name.toLowerCase().includes(needle) ||
        evaluation.description.toLowerCase().includes(needle),
    );
  }, [evaluations, query]);

  const columns: LogColumn<Evaluation>[] = [
    {
      key: "Name",
      width: 200,
      sortValue: (row) => row.name,
      render: (row) => (
        <Link
          href={`/evals/${row.id}/edit`}
          className="block min-w-0 max-w-full truncate text-sm font-medium text-white transition-colors hover:text-teal-300 hover:underline"
        >
          {row.name}
        </Link>
      ),
    },
    {
      key: "Description",
      width: 260,
      sortValue: (row) => row.description,
      render: (row) => (
        <span className="block truncate text-sm text-white/60" title={row.description}>
          {row.description || "No description"}
        </span>
      ),
    },
    {
      key: "Eval Turns",
      width: 130,
      sortValue: (row) => countEvalTurns(row),
      render: (row) => (
        <span className="block font-mono text-sm tabular-nums text-white/80">{countEvalTurns(row)}</span>
      ),
    },
    {
      key: "Total Turns",
      width: 130,
      sortValue: (row) => row.turns.length,
      render: (row) => (
        <span className="block font-mono text-sm tabular-nums text-white/80">{row.turns.length}</span>
      ),
    },
    {
      key: "Created At",
      width: 175,
      sortValue: (row) => Date.parse(row.createdAt),
      render: (row) => <span className="block truncate text-sm text-white/80">{formatLogTime(row.createdAt)}</span>,
    },
  ];

  const actionsColumn: LogColumn<Evaluation> = {
    key: "Actions",
    width: 200,
    align: "right",
    render: (row) => (
      <span className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => runEval(row.id, targetName(row))}
          className="flex h-8 flex-1 cursor-pointer items-center justify-center gap-2 rounded-md border border-zinc-800 text-sm text-white/80 transition-colors hover:bg-zinc-800 hover:text-white"
        >
          <Play className="h-3.5 w-3.5" />
          Run
        </button>
        <button
          type="button"
          aria-label={`Delete ${row.name}`}
          onClick={() => deleteEval(row.id)}
          className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </span>
    ),
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <EvalsHeader title="Evals" showCreate />

      {/* Nothing renders until storage is read, so the empty state can't flash. */}
      {!hydrated ? (
        <div className="flex-1" />
      ) : evaluations.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <LineChart className="h-14 w-14 text-zinc-600" strokeWidth={1.5} />
          <h2 className="mt-6 text-2xl font-semibold text-white">Test Your AI Agents</h2>
          <p className="mt-2 max-w-[340px] text-sm leading-6 text-white/45">
            Create evaluations to systematically test your AI agents against expected behaviors.
          </p>
          <p className="mt-5 max-w-[340px] text-sm leading-6 text-white/70">
            Evaluations help you ensure consistent quality by running mock conversations and validating
            responses against your criteria.
          </p>
          <Link
            href="/evals/new"
            className="mt-7 flex h-11 w-[330px] items-center justify-center gap-2 rounded-md bg-teal-600 text-sm font-medium text-white transition-colors hover:bg-teal-500"
          >
            <Plus className="h-4 w-4" />
            Create Evaluation
          </Link>
        </div>
      ) : (
        <>
          <EvalsTabs active="create" />
          <EvalsSearch
            value={query}
            onChange={setQuery}
            placeholder="Search evaluations by name or description..."
          />
          <LogsDataTable
            rows={rows}
            columns={columns}
            visibleKeys={columns.map((c) => c.key)}
            rowKey={(row) => row.id}
            defaultSort={{ key: "Created At", dir: "desc" }}
            trailingColumn={actionsColumn}
            empty={{ title: "No evaluations match your search.", icon: false }}
          />
        </>
      )}
    </div>
  );
}
