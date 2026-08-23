"use client";

/**
 * Uploaded files store.
 *
 * Same localStorage-backed external store as tools, squads, structured
 * outputs, and phone numbers — see `acalys-file.ts` for why only metadata
 * is kept.
 */

import { useCallback, useSyncExternalStore } from "react";
import type { AcalysFile, AcalysFileDraft } from "@/types/acalys-file";

const STORAGE_KEY = "acalys.files.v1";

const EMPTY: AcalysFile[] = [];
let cache: AcalysFile[] | null = null;
const listeners = new Set<() => void>();

function read(): AcalysFile[] {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    cache = raw ? (JSON.parse(raw) as AcalysFile[]) : EMPTY;
  } catch {
    // A corrupt entry just means starting from an empty list.
    cache = EMPTY;
  }
  return cache;
}

function write(next: AcalysFile[]) {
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
function serverSnapshot(): AcalysFile[] {
  return EMPTY;
}

const noopSubscribe = () => () => {};

export function useFiles() {
  const files = useSyncExternalStore(subscribe, read, serverSnapshot);
  /** False until the client has read storage, so the empty state can't flash. */
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  const addFiles = useCallback((drafts: AcalysFileDraft[]) => {
    if (drafts.length === 0) return;
    const now = new Date().toISOString();
    const added: AcalysFile[] = drafts.map((draft) => ({
      ...draft,
      id: crypto.randomUUID(),
      uploadedAt: now,
    }));
    write([...added, ...read()]);
  }, []);

  const deleteFile = useCallback((id: string) => {
    write(read().filter((file) => file.id !== id));
  }, []);

  return { files, hydrated, addFiles, deleteFile };
}
