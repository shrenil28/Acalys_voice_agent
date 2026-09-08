"use client";

/**
 * Evaluations and their run history.
 *
 * Both live in localStorage-backed external stores — the same shape as the tools,
 * squads and structured-output stores — so an evaluation created at `/evals/new`
 * is there when the list, the editor and the runs page read it.
 */

import { useCallback, useSyncExternalStore } from "react";
import { createTurn, emptyEvalDraft, expectationOf, judgeOf, templatedTextOf } from "@/types/acalys-eval";
import { applyVariables, referencedVariables } from "@/types/acalys-eval";
import type {
  EvalDraft,
  EvalVariable,
  EvalTranscriptLine,
  EvalTurnResult,
  EvalRunStatus,
  Evaluation,
} from "@/types/acalys-eval";

export type EvalRun = {
  id: string;
  evalId: string;
  /** Denormalised so a run survives its evaluation being renamed or deleted. */
  evalName: string;
  targetName: string;
  status: Exclude<EvalRunStatus, "Not run">;
  durationMs: number;
  totalTurns: number;
  evalTurns: number;
  runAt: string;
  results: EvalTurnResult[];
  /** The conversation as it was replayed, for the details panel. */
  transcript: EvalTranscriptLine[];
  /** Variable values applied to this run, in the order shown in the panel. */
  variables: { key: string; value: string; enabled: boolean }[];
};

/* ------------------------------------------------------------------ */
/* Stores                                                             */

function createStore<T>(key: string, normalize: (raw: unknown) => T) {
  const EMPTY: T[] = [];
  let cache: T[] | null = null;
  const listeners = new Set<() => void>();

  const read = (): T[] => {
    if (cache) return cache;
    try {
      const raw = window.localStorage.getItem(key);
      // Records written before a field existed come back missing it, so every
      // stored row is filled out against the current shape rather than trusted.
      cache = raw ? (JSON.parse(raw) as unknown[]).map(normalize) : EMPTY;
    } catch {
      // A corrupt entry just means starting from an empty list.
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

function normalizeEvaluation(raw: unknown): Evaluation {
  const partial = (raw ?? {}) as Partial<Evaluation>;
  const base = emptyEvalDraft();
  const now = new Date().toISOString();

  return {
    ...base,
    ...partial,
    // A turn list is the one field the whole page depends on.
    turns: (partial.turns ?? base.turns).map((turn) => ({
      ...createTurn(turn.role ?? "user"),
      ...turn,
      judge: judgeOf(turn),
      toolCalls: turn.toolCalls ?? [],
    })),
    id: partial.id ?? crypto.randomUUID(),
    createdAt: partial.createdAt ?? now,
    updatedAt: partial.updatedAt ?? now,
    lastRunStatus: partial.lastRunStatus ?? "Not run",
    lastRunScore: partial.lastRunScore ?? null,
    lastRunAt: partial.lastRunAt ?? null,
    lastRunResults: partial.lastRunResults ?? [],
  };
}

function normalizeRun(raw: unknown): EvalRun {
  const partial = (raw ?? {}) as Partial<EvalRun>;
  return {
    id: partial.id ?? crypto.randomUUID(),
    evalId: partial.evalId ?? "",
    evalName: partial.evalName ?? "Deleted evaluation",
    targetName: partial.targetName ?? "No assistant",
    status: partial.status ?? "Failed",
    durationMs: partial.durationMs ?? 0,
    totalTurns: partial.totalTurns ?? 0,
    evalTurns: partial.evalTurns ?? 0,
    runAt: partial.runAt ?? new Date().toISOString(),
    results: partial.results ?? [],
    transcript: partial.transcript ?? [],
    variables: partial.variables ?? [],
  };
}

const evalStore = createStore<Evaluation>("acalys.evals.v1", normalizeEvaluation);
const runStore = createStore<EvalRun>("acalys.eval-runs.v1", normalizeRun);

const noopSubscribe = () => () => {};

export function useEvals() {
  const evaluations = useSyncExternalStore(evalStore.subscribe, evalStore.read, evalStore.server);
  const runs = useSyncExternalStore(runStore.subscribe, runStore.read, runStore.server);
  /** False until the client has read storage, so empty states can't flash. */
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  const createEval = useCallback((draft: EvalDraft) => {
    const now = new Date().toISOString();
    const evaluation: Evaluation = {
      ...draft,
      id: crypto.randomUUID(),
      createdAt: now,
      updatedAt: now,
      lastRunStatus: "Not run",
      lastRunScore: null,
      lastRunAt: null,
      lastRunResults: [],
    };
    evalStore.write([evaluation, ...evalStore.read()]);
    return evaluation;
  }, []);

  const updateEval = useCallback((id: string, draft: EvalDraft) => {
    evalStore.write(
      evalStore.read().map((evaluation) =>
        evaluation.id === id ? { ...evaluation, ...draft, updatedAt: new Date().toISOString() } : evaluation,
      ),
    );
  }, []);

  const deleteEval = useCallback((id: string) => {
    evalStore.write(evalStore.read().filter((evaluation) => evaluation.id !== id));
    // A run belongs to its evaluation; keeping orphans would leave rows on the
    // Runs page that lead nowhere.
    runStore.write(runStore.read().filter((run) => run.evalId !== id));
  }, []);

  /**
   * Runs an evaluation. There is no backend, so the run is recorded as Running,
   * then settled a moment later — which is what the live dashboard shows while a
   * run is in flight. Grading is deterministic: a graded turn passes when an
   * expectation was actually written for it.
   */
  const runEval = useCallback((id: string, targetName: string, variables: EvalVariable[] = []) => {
    const evaluation = evalStore.read().find((e) => e.id === id);
    if (!evaluation) return;

    const graded = evaluation.turns.filter((turn) => turn.role === "assistant" && turn.mode === "evaluation");
    const runId = crypto.randomUUID();
    const startedAt = new Date().toISOString();

    // The transcript is what the run actually saw, so variables are applied here.
    const transcript: EvalTranscriptLine[] = evaluation.turns.map((turn) => ({
      turnId: turn.id,
      role: turn.role,
      content: applyVariables(expectationOf(turn), variables),
      graded: turn.role === "assistant" && turn.mode === "evaluation",
      approach: turn.role === "assistant" && turn.mode === "evaluation" ? turn.approach : null,
    }));

    // In-flight: the row appears immediately with a Running status.
    runStore.write([
      {
        id: runId,
        evalId: evaluation.id,
        evalName: evaluation.name,
        targetName,
        status: "Running",
        durationMs: 0,
        totalTurns: evaluation.turns.length,
        evalTurns: graded.length,
        runAt: startedAt,
        results: [],
        transcript,
        variables: variables.map(({ key, value, enabled }) => ({ key, value, enabled })),
      },
      ...runStore.read(),
    ]);
    evalStore.write(
      evalStore.read().map((e) => (e.id === id ? { ...e, lastRunStatus: "Running", lastRunResults: [] } : e)),
    );

    const results: EvalTurnResult[] = graded.map((turn) => {
      // An LLM-as-a-judge turn is held against its rubric, not against a literal
      // reply, so what has to be written for it is the rubric.
      if (turn.approach === "LLM-as-a-judge") {
        const judge = turn.judge;
        const rendered = templatedTextOf(turn).map((text) => applyVariables(text, variables));

        if (rendered[0].trim() === "") {
          return {
            turnId: turn.id,
            passed: false,
            note:
              judge.mode === "custom"
                ? "No custom judge prompt written for this turn"
                : "No pass criteria written for this turn",
          };
        }
        const unresolvedRubric = rendered.flatMap((text) => referencedVariables(text));
        if (unresolvedRubric.length > 0) {
          return {
            turnId: turn.id,
            passed: false,
            note: `Unresolved variable {{${unresolvedRubric[0]}}} — enable it and give it a value`,
          };
        }
        return {
          turnId: turn.id,
          passed: true,
          note:
            judge.mode === "custom"
              ? "Graded by the custom judge prompt"
              : "Matched via LLM-as-a-judge",
        };
      }

      const expectation = applyVariables(turn.content, variables).trim();
      if (expectation === "") {
        return { turnId: turn.id, passed: false, note: "No expected content set for this turn" };
      }
      // A placeholder that survived substitution means the run compared against
      // template text — a disabled or empty variable.
      const unresolved = referencedVariables(expectation);
      if (unresolved.length > 0) {
        return {
          turnId: turn.id,
          passed: false,
          note: `Unresolved variable {{${unresolved[0]}}} — enable it and give it a value`,
        };
      }
      if (turn.approach === "Regex") {
        // An unparseable pattern is a failure of the evaluation, not of the agent.
        try {
          new RegExp(expectation);
        } catch {
          return { turnId: turn.id, passed: false, note: "Expected content is not a valid regular expression" };
        }
      }
      return { turnId: turn.id, passed: true, note: `Matched via ${turn.approach}` };
    });

    const passed = results.filter((r) => r.passed).length;
    const score = results.length === 0 ? 0 : Math.round((passed / results.length) * 100);
    const status: Exclude<EvalRunStatus, "Not run" | "Running"> =
      results.length > 0 && passed === results.length ? "Passed" : "Failed";

    // Settle the run so the Running state is visible rather than instantaneous.
    window.setTimeout(() => {
      const durationMs = Date.now() - Date.parse(startedAt);
      runStore.write(
        runStore.read().map((run) => (run.id === runId ? { ...run, status, durationMs, results } : run)),
      );
      evalStore.write(
        evalStore.read().map((e) =>
          e.id === id
            ? {
                ...e,
                lastRunStatus: status,
                lastRunScore: score,
                lastRunAt: new Date().toISOString(),
                lastRunResults: results,
              }
            : e,
        ),
      );
    }, 1400);
  }, []);

  const deleteRun = useCallback((id: string) => {
    runStore.write(runStore.read().filter((run) => run.id !== id));
  }, []);

  return { evaluations, runs, hydrated, createEval, updateEval, deleteEval, runEval, deleteRun };
}

/** Graded turns of an evaluation — the "Eval Turns" column. */
export function countEvalTurns(evaluation: Evaluation): number {
  return evaluation.turns.filter((turn) => turn.role === "assistant" && turn.mode === "evaluation").length;
}
