"use client";

/**
 * `/simulations/runs` — every suite run, with the time-range, status and target
 * filters from the live page and the same pitch when nothing has run yet.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import { Calendar, ChevronLeft, ChevronRight, CirclePlus, List, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { formatLogTime } from "../logs/log-cells";
import { RowsPerPageSelect } from "../logs/log-primitives";
import { Dropdown } from "../assistants/panel-primitives";
import { useSimulationSuites } from "@/features/simulations/use-simulation-suites";
import type { SimulationRun } from "@/types/acalys-simulation";

const TIME_RANGES = ["All time", "Last 24 hours", "Last 7 days", "Last 30 days"];
const STATUSES = ["All statuses", "Running", "Passed", "Failed"];

const DAY = 86_400_000;

function StatusChip({ status }: { status: SimulationRun["status"] }) {
  return (
    <span
      className={cn(
        "inline-block rounded-full px-2 py-0.5 text-xs",
        status === "Passed"
          ? "bg-emerald-500/10 text-emerald-300"
          : status === "Failed"
            ? "bg-rose-500/10 text-rose-300"
            : "bg-amber-500/10 text-amber-300",
      )}
    >
      {status === "Running" ? "Running..." : status}
    </span>
  );
}

export function SimulationRunsView() {
  const { runs, suites, hydrated, deleteRun } = useSimulationSuites();

  const [range, setRange] = useState(TIME_RANGES[0]);
  const [status, setStatus] = useState(STATUSES[0]);
  const [target, setTarget] = useState("All assistants or squads");
  const [rowsPerPage, setRowsPerPage] = useState("20");
  const [page, setPage] = useState(0);
  const [openRunId, setOpenRunId] = useState<string | null>(null);

  const targetOptions = useMemo(() => {
    const names = new Set<string>();
    for (const suite of suites) for (const member of suite.members) names.add(member.name);
    return ["All assistants or squads", ...[...names].sort()];
  }, [suites]);

  const filtered = useMemo(() => {
    /* Ranges are measured back from the newest run rather than the wall clock, so
     * filtering is a pure function of the data. */
    const latest = runs.reduce((newest, run) => Math.max(newest, Date.parse(run.startedAt)), 0);
    const cutoff =
      range === "Last 24 hours"
        ? latest - DAY
        : range === "Last 7 days"
          ? latest - 7 * DAY
          : range === "Last 30 days"
            ? latest - 30 * DAY
            : 0;

    return runs.filter(
      (run) =>
        Date.parse(run.startedAt) >= cutoff &&
        (status === "All statuses" || run.status === status) &&
        (target === "All assistants or squads" || run.targets.includes(target)),
    );
  }, [runs, range, status, target]);

  const perPage = Number(rowsPerPage);
  const pageCount = Math.max(1, Math.ceil(filtered.length / perPage));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = filtered.slice(safePage * perPage, safePage * perPage + perPage);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-neutral-900 font-sans text-white">
      <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 px-4">
        <h1 className="font-semibold">Runs</h1>
        <div className="ml-auto flex items-center gap-2">
          <Link
            href="/"
            aria-label="Open Composer"
            className="flex h-8 items-center gap-2 rounded-md border border-zinc-800/50 bg-neutral-900 px-2.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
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
          <Link
            href="/simulations/suites/new"
            className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-800 px-3 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
          >
            <CirclePlus className="h-4 w-4" />
            Create suite
          </Link>
        </div>
      </div>

      {/* Filters */}
      <div className="flex shrink-0 flex-wrap items-end gap-3 px-4 pt-4">
        <div className="w-[170px]">
          <div className="mb-1 flex items-center gap-1.5 text-xs text-white/50">
            <Calendar className="h-3 w-3" />
            Time range
          </div>
          <Dropdown
            ariaLabel="Time range"
            value={range}
            options={TIME_RANGES.map((r) => ({ value: r, label: r }))}
            onChange={(next) => {
              setRange(next);
              setPage(0);
            }}
          />
        </div>
        <div className="w-[170px]">
          <div className="mb-1 text-xs text-white/50">Status</div>
          <Dropdown
            ariaLabel="Status"
            value={status}
            options={STATUSES.map((s) => ({ value: s, label: s }))}
            onChange={(next) => {
              setStatus(next);
              setPage(0);
            }}
          />
        </div>
        <div className="w-[230px]">
          <div className="mb-1 text-xs text-white/50">Assistant or squad</div>
          <Dropdown
            ariaLabel="Assistant or squad"
            value={target}
            options={targetOptions.map((t) => ({ value: t, label: t }))}
            onChange={(next) => {
              setTarget(next);
              setPage(0);
            }}
          />
        </div>
      </div>

      {/* Body */}
      {!hydrated ? (
        <div className="flex-1" />
      ) : runs.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <List className="h-10 w-10 text-zinc-600" strokeWidth={1.5} />
          <h2 className="mt-5 text-xl font-semibold text-white">Run a simulation to see results here</h2>
          <p className="mt-2 max-w-[300px] text-sm leading-6 text-white/50">
            Simulations run your assistant or squad through repeatable scenarios so you can catch issues before a
            real call.
          </p>
          <div className="mt-5 flex items-center gap-2">
            <Link
              href="/simulations/suites/new"
              className="flex h-9 items-center rounded-md bg-teal-500 px-4 text-sm font-medium text-white transition-colors hover:bg-teal-400"
            >
              Get started
            </Link>
            <Link
              href="/"
              aria-label="Open Composer"
              className="flex h-9 items-center gap-2 rounded-md border border-zinc-800 bg-neutral-900 px-3 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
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
          </div>
        </div>
      ) : (
        <div className="mt-4 flex-1 overflow-auto px-4">
          <div className="grid grid-cols-[1.4fr_1.6fr_120px_110px_120px_180px_44px] items-center gap-4 border-y border-zinc-800 bg-black px-2 py-2.5 text-sm text-white/70">
            <span>Suite</span>
            <span>Assistant or squad</span>
            <span>Status</span>
            <span>Duration</span>
            <span>Simulations</span>
            <span>Started At</span>
            <span />
          </div>

          {pageRows.map((run) => (
            <div key={run.id}>
              <div
                onClick={() => setOpenRunId(openRunId === run.id ? null : run.id)}
                className="grid cursor-pointer grid-cols-[1.4fr_1.6fr_120px_110px_120px_180px_44px] items-center gap-4 border-b border-zinc-800/60 px-2 py-3 transition-colors hover:bg-white/[0.02]"
              >
                <span className="truncate text-sm font-medium text-white">{run.suiteName}</span>
                <span className="truncate text-sm text-white/70">{run.targets}</span>
                <StatusChip status={run.status} />
                <span className="font-mono text-sm tabular-nums text-white/80">
                  {run.status === "Running" || run.durationMs < 1000 ? "< 1s" : `${(run.durationMs / 1000).toFixed(1)}s`}
                </span>
                <span className="font-mono text-sm tabular-nums text-white/80">
                  {run.items.filter((item) => item.status === "Passed").length}/{run.items.length}
                </span>
                <span className="truncate text-sm text-white/80">{formatLogTime(run.startedAt)}</span>
                <button
                  type="button"
                  aria-label={`Delete run of ${run.suiteName}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    deleteRun(run.id);
                  }}
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* Per-simulation results, expanded in place. */}
              {openRunId === run.id ? (
                <ul className="border-b border-zinc-800/60 bg-black/30 px-2 py-2">
                  {run.items.map((item, index) => (
                    <li
                      key={`${item.simulationId}-${item.targetName}-${index}`}
                      className="flex items-center gap-3 px-2 py-2"
                    >
                      <StatusChip status={item.status} />
                      <span className="min-w-0 flex-1 truncate text-sm text-white/85">
                        {item.scenarioName}
                        <span className="mx-2 text-white/30">→</span>
                        <span className="text-white/55">{item.personalityName}</span>
                        <span className="mx-2 text-white/30">·</span>
                        <span className="text-white/55">{item.targetName}</span>
                      </span>
                      <span className="shrink-0 text-xs text-white/40">{item.note}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ))}
        </div>
      )}

      {/* Footer */}
      <div className="mt-auto flex shrink-0 items-center justify-between border-t border-zinc-800 px-4 py-3">
        <span className="flex items-center gap-2">
          <button
            type="button"
            disabled={safePage === 0}
            onClick={() => setPage(Math.max(0, safePage - 1))}
            className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-2 text-sm text-white/70 transition-colors hover:bg-white/5 hover:text-white disabled:cursor-not-allowed disabled:opacity-30"
          >
            <ChevronLeft className="h-4 w-4" />
            Previous
          </button>
          <span className="text-sm text-white/70">
            Page {safePage + 1} of {pageCount}
          </span>
          <button
            type="button"
            disabled={safePage >= pageCount - 1}
            onClick={() => setPage(Math.min(pageCount - 1, safePage + 1))}
            className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-2 text-sm text-white/70 transition-colors hover:bg-white/5 hover:text-white disabled:cursor-not-allowed disabled:opacity-30"
          >
            Next
            <ChevronRight className="h-4 w-4" />
          </button>
        </span>
        <span className="flex items-center gap-2">
          <span className="text-sm text-white/60">Rows per page</span>
          <RowsPerPageSelect
            value={rowsPerPage}
            onChange={(next) => {
              setRowsPerPage(next);
              setPage(0);
            }}
          />
        </span>
      </div>
    </div>
  );
}
