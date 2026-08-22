"use client";

/**
 * API keys store.
 *
 * An account always has a private and a public key, so this seeds that pair on
 * a first visit the way `use-boards` seeds a board.
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { ApiKey, ApiKeyDraft } from "@/types/acalys-api-key";

const STORAGE_KEY = "acalys.api-keys.v1";

const EMPTY: ApiKey[] = [];
let cache: ApiKey[] | null = null;
const listeners = new Set<() => void>();

function read(): ApiKey[] {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    cache = raw ? (JSON.parse(raw) as ApiKey[]) : EMPTY;
  } catch {
    // A corrupt entry just means starting from an empty list.
    cache = EMPTY;
  }
  return cache;
}

function write(next: ApiKey[]) {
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
function serverSnapshot(): ApiKey[] {
  return EMPTY;
}

const noopSubscribe = () => () => {};

function makeKey(draft: ApiKeyDraft, seeded = false): ApiKey {
  return {
    ...draft,
    id: crypto.randomUUID(),
    token: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    ...(seeded ? { seeded: true } : {}),
  };
}

export function useApiKeys() {
  const keys = useSyncExternalStore(subscribe, read, serverSnapshot);
  /** False until the client has read storage, so nothing flashes. */
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  // Every account ships with one key of each scope.
  useEffect(() => {
    if (!hydrated || read().length > 0) return;
    write([
      makeKey(
        { scope: "private", name: "", allowedOrigins: [], allowedAssistants: [], transientAssistants: false },
        true,
      ),
      makeKey(
        { scope: "public", name: "", allowedOrigins: [], allowedAssistants: [], transientAssistants: true },
        true,
      ),
    ]);
  }, [hydrated]);

  const createKey = useCallback((draft: ApiKeyDraft) => {
    const key = makeKey(draft);
    write([...read(), key]);
    return key;
  }, []);

  const deleteKey = useCallback((id: string) => {
    write(read().filter((key) => key.id !== id));
  }, []);

  return { keys, hydrated, createKey, deleteKey };
}
