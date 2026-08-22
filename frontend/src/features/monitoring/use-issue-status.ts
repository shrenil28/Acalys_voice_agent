"use client";

/**
 * Issue workflow state — localStorage-backed, in the same shape as the monitors,
 * evals and simulation stores.
 *
 * Issues themselves are derived from the call history, so only what a person did
 * to them lives here: acknowledged, resolved, and when that happened. That is
 * what MTTR is measured from.
 */

import { useCallback, useSyncExternalStore } from "react";
import type { IssueStatus } from "@/features/monitoring/issues-data";

const STORAGE_KEY = "acalys.issueStatus.v1";

export type IssueState = {
  status: IssueStatus;
  /** When the issue was resolved, for time-to-resolve. */
  resolvedAt: string | null;
  updatedAt: string;
};

export type IssueStateMap = Record<string, IssueState>;

const EMPTY: IssueStateMap = {};
let cache: IssueStateMap | null = null;
const listeners = new Set<() => void>();

/** Records written before a field existed come back filled out, not trusted as-is. */
function normalize(raw: unknown): IssueStateMap {
  const source = (raw ?? {}) as Record<string, Partial<IssueState>>;
  const now = new Date().toISOString();
  const next: IssueStateMap = {};
  for (const [id, value] of Object.entries(source)) {
    next[id] = {
      status: value?.status ?? "New",
      resolvedAt: value?.resolvedAt ?? null,
      updatedAt: value?.updatedAt ?? now,
    };
  }
  return next;
}

function read(): IssueStateMap {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    cache = raw ? normalize(JSON.parse(raw)) : EMPTY;
  } catch {
    cache = EMPTY;
  }
  return cache;
}

function write(next: IssueStateMap) {
  cache = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage can be full or blocked; the in-memory map still works.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const noopSubscribe = () => () => {};

export function useIssueStatus() {
  const states = useSyncExternalStore(subscribe, read, () => EMPTY);
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  const setStatus = useCallback((id: string, status: IssueStatus) => {
    const now = new Date().toISOString();
    const previous = read()[id];
    write({
      ...read(),
      [id]: {
        status,
        // Re-opening clears the resolve stamp so MTTR only counts closed issues.
        resolvedAt: status === "Resolved" ? (previous?.resolvedAt ?? now) : null,
        updatedAt: now,
      },
    });
  }, []);

  /** The stored state for an issue, or the default "New". */
  const stateOf = useCallback(
    (id: string): IssueState => states[id] ?? { status: "New", resolvedAt: null, updatedAt: "" },
    [states],
  );

  return { states, hydrated, setStatus, stateOf };
}
