"use client";

/**
 * Monitors store — localStorage-backed, the same shape as the tools, squads,
 * evals, structured-output and simulation stores.
 */

import { useCallback, useSyncExternalStore } from "react";
import {
  categoryOf,
  defaultMonitorDrafts,
  defaultThreshold,
  emptyMonitorDraft,
  type Monitor,
  type MonitorDraft,
} from "@/types/acalys-monitor";

const STORAGE_KEY = "acalys.monitors.v2";

const EMPTY: Monitor[] = [];
let cache: Monitor[] | null = null;
const listeners = new Set<() => void>();

/** Rows written before a field existed come back filled out, not trusted as-is. */
function normalize(raw: unknown): Monitor {
  const partial = (raw ?? {}) as Partial<Monitor> & { category?: string };
  const now = new Date().toISOString();
  // Records predate the events array and the Effectiveness rename.
  const events = partial.events ?? (partial.event ? [partial.event] : []);
  const stored = partial.category as string | undefined;
  const category = (stored === "Quality" ? "Effectiveness" : stored) as Monitor["category"] | undefined;

  return {
    ...emptyMonitorDraft(),
    ...partial,
    category: category ?? categoryOf(events[0] ?? ""),
    events,
    event: events[0] ?? partial.event ?? "",
    thresholds: partial.thresholds?.length ? partial.thresholds : [defaultThreshold()],
    notifiers: partial.notifiers ?? [],
    assistantIds: partial.assistantIds ?? [],
    id: partial.id ?? crypto.randomUUID(),
    lastTriggeredAt: partial.lastTriggeredAt ?? null,
    createdAt: partial.createdAt ?? now,
    updatedAt: partial.updatedAt ?? now,
  };
}

function read(): Monitor[] {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    cache = raw ? (JSON.parse(raw) as unknown[]).map(normalize) : EMPTY;
  } catch {
    cache = EMPTY;
  }
  return cache;
}

function write(next: Monitor[]) {
  cache = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage can be full or blocked; the in-memory list still works.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const noopSubscribe = () => () => {};

function toMonitor(draft: MonitorDraft): Monitor {
  const now = new Date().toISOString();
  return { ...draft, id: crypto.randomUUID(), lastTriggeredAt: null, createdAt: now, updatedAt: now };
}

export function useMonitors() {
  const monitors = useSyncExternalStore(subscribe, read, () => EMPTY);
  /** False until the client has read storage, so the empty state can't flash. */
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  const createMonitor = useCallback((draft: MonitorDraft) => {
    const monitor = toMonitor(draft);
    write([monitor, ...read()]);
    return monitor;
  }, []);

  const updateMonitor = useCallback((id: string, draft: MonitorDraft) => {
    write(
      read().map((monitor) =>
        monitor.id === id ? { ...monitor, ...draft, updatedAt: new Date().toISOString() } : monitor,
      ),
    );
  }, []);

  const deleteMonitor = useCallback((id: string) => {
    write(read().filter((monitor) => monitor.id !== id));
  }, []);

  const setStatus = useCallback((id: string, status: Monitor["status"]) => {
    write(
      read().map((monitor) =>
        monitor.id === id ? { ...monitor, status, updatedAt: new Date().toISOString() } : monitor,
      ),
    );
  }, []);

  /** Turns on the starter set, skipping any event already being watched. */
  const enableDefaults = useCallback(() => {
    const watched = new Set(read().map((monitor) => monitor.event));
    const added = defaultMonitorDrafts()
      .filter((draft) => !watched.has(draft.event))
      .map(toMonitor);
    if (added.length > 0) write([...added, ...read()]);
    return added.length;
  }, []);

  return { monitors, hydrated, createMonitor, updateMonitor, deleteMonitor, setStatus, enableDefaults };
}
