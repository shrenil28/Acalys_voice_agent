"use client";

/**
 * Structured outputs store.
 *
 * They're created from two places — the assistant editor's Analysis tab and the
 * account-wide Structured Outputs page — and they survive reloads, so they live
 * in a localStorage-backed external store rather than component state, the same
 * shape as the tools and squads stores.
 */

import { useCallback, useSyncExternalStore } from "react";
import type { StructuredOutput, StructuredOutputDraft } from "@/types/acalys-structured-output";

const STORAGE_KEY = "acalys.structured-outputs.v1";

const EMPTY: StructuredOutput[] = [];
let cache: StructuredOutput[] | null = null;
const listeners = new Set<() => void>();

function read(): StructuredOutput[] {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    cache = raw ? (JSON.parse(raw) as StructuredOutput[]) : EMPTY;
  } catch {
    // A corrupt entry just means starting from an empty list.
    cache = EMPTY;
  }
  return cache;
}

function write(next: StructuredOutput[]) {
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

/** The server has no storage, so it renders the empty list. */
function serverSnapshot(): StructuredOutput[] {
  return EMPTY;
}

const noopSubscribe = () => () => {};

export function useStructuredOutputs() {
  const outputs = useSyncExternalStore(subscribe, read, serverSnapshot);
  /** False until the client has read storage, so the empty state can't flash. */
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  const createOutput = useCallback((draft: StructuredOutputDraft) => {
    const now = new Date().toISOString();
    const output: StructuredOutput = {
      ...draft,
      id: crypto.randomUUID(),
      createdAt: now,
      updatedAt: now,
    };
    write([output, ...read()]);
    return output;
  }, []);

  const updateOutput = useCallback((id: string, draft: StructuredOutputDraft) => {
    write(
      read().map((output) =>
        output.id === id ? { ...output, ...draft, updatedAt: new Date().toISOString() } : output,
      ),
    );
  }, []);

  const deleteOutput = useCallback((id: string) => {
    write(read().filter((output) => output.id !== id));
  }, []);

  return { outputs, hydrated, createOutput, updateOutput, deleteOutput };
}
