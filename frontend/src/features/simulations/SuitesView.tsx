"use client";

/**
 * `/simulations/suites` — the suites rail on the left, and either the
 * "start testing" pitch or the selected suite's summary on the right. Editing a
 * suite opens the wizard at `/simulations/suites/<id>`.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowUpRight, CirclePlus, FlaskConical, Pencil, Play, Search, Trash2, User, Users } from "lucide-react";
import { cn } from "@/lib/utils";
import { ComposerIcon } from "@/components/dashboard/icons";
import { useSimulationSuites } from "@/features/simulations/use-simulation-suites";
import { isSimulationComplete } from "@/types/acalys-simulation";
import { acalysDocsUrl } from "@/lib/product-links";

/** Summary of the selected suite: its targets and its simulations. */
function SuiteSummary({ suiteId }: { suiteId: string }) {
  const { suites, deleteSuite, runSuite } = useSimulationSuites();
  const router = useRouter();
  const suite = suites.find((s) => s.id === suiteId);

  if (!suite) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-center text-sm text-white/50">
        That suite no longer exists.
      </div>
    );
  }

  const runnable = suite.simulations.length > 0 && suite.simulations.every(isSimulationComplete);

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-zinc-800 px-4">
        <h1 className="min-w-0 flex-1 truncate font-semibold">{suite.name}</h1>
        <Link
          href={`/simulations/suites/${suite.id}`}
          className="flex h-8 items-center gap-1.5 rounded-md border border-zinc-800 px-2.5 text-sm text-white/80 transition-colors hover:bg-zinc-800 hover:text-white"
        >
          <Pencil className="h-3.5 w-3.5" />
          Edit
        </Link>
        <button
          type="button"
          disabled={!runnable}
          title={runnable ? undefined : "Every simulation needs a scenario name and intent"}
          onClick={() => {
            runSuite(suite);
            router.push("/simulations/runs");
          }}
          className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-teal-500 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-400 disabled:cursor-not-allowed disabled:bg-teal-700/50 disabled:text-white/50"
        >
          <Play className="h-3.5 w-3.5" />
          Run suite
        </button>
        <button
          type="button"
          aria-label="Delete suite"
          onClick={() => {
            deleteSuite(suite.id);
            router.push("/simulations/suites");
          }}
          className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-white/40 transition-colors hover:bg-rose-500/10 hover:text-rose-300"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex-1 overflow-auto p-6">
        <div className="mx-auto max-w-screen-md">
          <section>
            <h2 className="text-sm font-semibold text-white/80">Runs against</h2>
            <div className="mt-2 flex flex-wrap gap-2">
              {suite.members.map((member) => (
                <span
                  key={member.id}
                  className="flex items-center gap-1.5 rounded-md border border-zinc-800 bg-black/30 px-2 py-1 text-xs text-white/80"
                >
                  {member.kind === "squad" ? (
                    <Users className="h-3.5 w-3.5 text-white/40" />
                  ) : (
                    <User className="h-3.5 w-3.5 text-white/40" />
                  )}
                  {member.name}
                </span>
              ))}
            </div>
          </section>

          <section className="mt-8">
            <h2 className="text-sm font-semibold text-white/80">
              Simulations <span className="font-normal text-white/45">{suite.simulations.length}</span>
            </h2>

            <ul className="mt-3 space-y-2">
              {suite.simulations.map((simulation, index) => (
                <li key={simulation.id} className="rounded-lg border border-zinc-800 bg-neutral-900 px-4 py-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-white">Simulation {index + 1}</p>
                      <p className="mt-1 truncate text-sm text-white/50">
                        Scenario:{" "}
                        <span className="text-white/80">{simulation.scenarioName || "Untitled scenario"}</span>
                        <span className="mx-2 text-white/30">→</span>
                        Personality: <span className="text-white/80">{simulation.personality.name}</span>
                      </p>
                      {simulation.intent ? (
                        <p className="mt-1 line-clamp-2 text-xs text-white/40">{simulation.intent}</p>
                      ) : null}
                    </div>
                    {!isSimulationComplete(simulation) ? (
                      <span
                        title="Needs a scenario name and intent"
                        className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-rose-500"
                      />
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}

export function SuitesView() {
  const { suites, hydrated } = useSimulationSuites();
  const selectedId = useSearchParams().get("suite");
  const [query, setQuery] = useState("");

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return suites;
    return suites.filter((suite) => suite.name.toLowerCase().includes(needle));
  }, [suites, query]);

  return (
    <div className="flex h-full w-full overflow-hidden bg-neutral-900 font-sans text-white">
      {/* Suites rail */}
      <div className="flex w-[400px] shrink-0 flex-col overflow-hidden border-r border-zinc-800">
        <div className="flex h-[52px] shrink-0 items-center justify-between px-4">
          <h1 className="flex items-center gap-2 font-semibold">
            Suites
            <span className="rounded bg-white/10 px-1.5 py-0.5 text-xs font-medium text-white/70">
              {suites.length}
            </span>
          </h1>
          <a
            href={acalysDocsUrl("/test/simulations")}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1 text-sm text-white/50 transition-colors hover:text-white"
          >
            Docs
            <ArrowUpRight className="h-3.5 w-3.5" />
          </a>
        </div>

        <div className="px-4">
          <Link
            href="/simulations/suites/new"
            className="flex h-9 w-full items-center justify-center gap-2 rounded-md border border-zinc-800 bg-neutral-900 text-sm font-medium text-white transition-colors hover:bg-zinc-800"
          >
            <CirclePlus className="h-4 w-4" />
            Create suite
          </Link>

          <div className="relative mt-3">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/40" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search suites"
              aria-label="Search suites"
              className="h-9 w-full rounded-md border border-zinc-800 bg-neutral-900 pl-9 pr-3 text-sm text-white outline-none transition-colors placeholder:text-white/40 hover:border-zinc-700 focus-visible:border-teal-500"
            />
          </div>
        </div>

        <ul className="mt-3 flex-1 overflow-auto px-2 pb-3">
          {rows.map((suite) => (
            <li key={suite.id}>
              <Link
                href={`/simulations/suites?suite=${suite.id}`}
                className={cn(
                  "block rounded-md px-3 py-2.5 transition-colors",
                  suite.id === selectedId ? "bg-teal-500/10" : "hover:bg-white/5",
                )}
              >
                <span className="block truncate text-sm font-medium text-white">{suite.name}</span>
                <span className="mt-0.5 block truncate text-xs text-white/45">
                  {suite.members.length} target{suite.members.length === 1 ? "" : "s"} ·{" "}
                  {suite.simulations.length} simulation{suite.simulations.length === 1 ? "" : "s"}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </div>

      {/* Detail / empty state */}
      {hydrated && selectedId ? (
        <SuiteSummary suiteId={selectedId} />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <FlaskConical className="h-12 w-12 text-zinc-600" strokeWidth={1.5} />
          <h2 className="mt-5 max-w-[320px] text-xl font-semibold text-white">
            Start testing your assistants or squads
          </h2>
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
      )}
    </div>
  );
}
