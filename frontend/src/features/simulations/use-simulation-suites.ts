"use client";

/**
 * Simulation suites and their runs — localStorage-backed external stores, the
 * same shape as the tools, squads, evals and structured-output stores, so a suite
 * saved in the wizard is there when the suites list and the runs page read it.
 */

import { useCallback, useSyncExternalStore } from "react";
import { defaultPersonality } from "@/features/simulations/simulation-catalogue";
import {
  isSimulationComplete,
  type Simulation,
  type SimulationRun,
  type SimulationRunItem,
  type SimulationSuite,
  type SuiteMember,
} from "@/types/acalys-simulation";

function createStore<T>(key: string, normalize: (raw: unknown) => T) {
  const EMPTY: T[] = [];
  let cache: T[] | null = null;
  const listeners = new Set<() => void>();

  const read = (): T[] => {
    if (cache) return cache;
    try {
      const raw = window.localStorage.getItem(key);
      // Rows written before a field existed come back filled out, not trusted.
      cache = raw ? (JSON.parse(raw) as unknown[]).map(normalize) : EMPTY;
    } catch {
      cache = EMPTY;
    }
    return cache;
  };

  const write = (next: T[]) => {
    cache = next;
    try {
      window.localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Storage can be full or blocked; the in-memory list still works.
    }
    for (const listener of listeners) listener();
  };

  return {
    read,
    write,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    server: () => EMPTY,
  };
}

function normalizeSimulation(raw: unknown): Simulation {
  const partial = (raw ?? {}) as Partial<Simulation>;
  return {
    id: partial.id ?? crypto.randomUUID(),
    scenarioName: partial.scenarioName ?? "",
    intent: partial.intent ?? "",
    personality: { ...defaultPersonality(), ...(partial.personality ?? {}) },
    successCriteria: partial.successCriteria ?? [],
    variables: partial.variables ?? [],
    toolMocks: partial.toolMocks ?? [],
    webhookOnStart: partial.webhookOnStart ?? false,
    webhookOnEnd: partial.webhookOnEnd ?? false,
  };
}

function normalizeSuite(raw: unknown): SimulationSuite {
  const partial = (raw ?? {}) as Partial<SimulationSuite>;
  const now = new Date().toISOString();
  return {
    id: partial.id ?? crypto.randomUUID(),
    name: partial.name ?? "Untitled suite",
    members: partial.members ?? [],
    simulations: (partial.simulations ?? []).map(normalizeSimulation),
    createdAt: partial.createdAt ?? now,
    updatedAt: partial.updatedAt ?? now,
  };
}

function normalizeRun(raw: unknown): SimulationRun {
  const partial = (raw ?? {}) as Partial<SimulationRun>;
  return {
    id: partial.id ?? crypto.randomUUID(),
    suiteId: partial.suiteId ?? "",
    suiteName: partial.suiteName ?? "Deleted suite",
    targets: partial.targets ?? "",
    status: partial.status ?? "Failed",
    startedAt: partial.startedAt ?? new Date().toISOString(),
    durationMs: partial.durationMs ?? 0,
    items: partial.items ?? [],
  };
}

const suiteStore = createStore<SimulationSuite>("acalys.simulation-suites.v1", normalizeSuite);
const runStore = createStore<SimulationRun>("acalys.simulation-runs.v1", normalizeRun);

const noopSubscribe = () => () => {};

export function useSimulationSuites() {
  const suites = useSyncExternalStore(suiteStore.subscribe, suiteStore.read, suiteStore.server);
  const runs = useSyncExternalStore(runStore.subscribe, runStore.read, runStore.server);
  /** False until the client has read storage, so empty states can't flash. */
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  const saveSuite = useCallback(
    (suite: { id?: string; name: string; members: SuiteMember[]; simulations: Simulation[] }) => {
      const now = new Date().toISOString();
      const existing = suite.id ? suiteStore.read().find((s) => s.id === suite.id) : undefined;

      const next: SimulationSuite = {
        id: existing?.id ?? suite.id ?? crypto.randomUUID(),
        name: suite.name.trim() || "Untitled suite",
        members: suite.members,
        simulations: suite.simulations,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };

      suiteStore.write(
        existing
          ? suiteStore.read().map((s) => (s.id === next.id ? next : s))
          : [next, ...suiteStore.read()],
      );
      return next;
    },
    [],
  );

  const deleteSuite = useCallback((id: string) => {
    suiteStore.write(suiteStore.read().filter((suite) => suite.id !== id));
    // A run belongs to its suite; orphans would point nowhere.
    runStore.write(runStore.read().filter((run) => run.suiteId !== id));
  }, []);

  /**
   * Runs a suite. There is no backend, so the run is recorded as Running and
   * settled a moment later. A simulation passes when it is fully specified —
   * a scenario, an intent, and every enabled tool mock actually chosen.
   */
  const runSuite = useCallback((suite: SimulationSuite) => {
    const runId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const targets = suite.members.map((member) => member.name).join(", ");

    const items: SimulationRunItem[] = suite.simulations.flatMap((simulation) =>
      suite.members.map((member) => {
        const brokenMock = simulation.toolMocks.find((mock) => mock.enabled && mock.tool === "");
        const complete = isSimulationComplete(simulation) && brokenMock === undefined;
        return {
          simulationId: simulation.id,
          scenarioName: simulation.scenarioName || "Untitled scenario",
          personalityName: simulation.personality.name,
          targetName: member.name,
          status: complete ? ("Passed" as const) : ("Failed" as const),
          note: complete
            ? "Scenario completed and met its criteria"
            : brokenMock
              ? "A tool mock is enabled but no tool is selected"
              : "Scenario is missing a name or intent",
        };
      }),
    );

    runStore.write([
      {
        id: runId,
        suiteId: suite.id,
        suiteName: suite.name,
        targets,
        status: "Running",
        startedAt,
        durationMs: 0,
        items: items.map((item) => ({ ...item, status: "Running" as const, note: "Running…" })),
      },
      ...runStore.read(),
    ]);

    window.setTimeout(() => {
      const status = items.length > 0 && items.every((item) => item.status === "Passed") ? "Passed" : "Failed";
      runStore.write(
        runStore.read().map((run) =>
          run.id === runId
            ? { ...run, status, items, durationMs: Date.now() - Date.parse(startedAt) }
            : run,
        ),
      );
    }, 1600);

    return runId;
  }, []);

  const deleteRun = useCallback((id: string) => {
    runStore.write(runStore.read().filter((run) => run.id !== id));
  }, []);

  return { suites, runs, hydrated, saveSuite, deleteSuite, runSuite, deleteRun };
}
