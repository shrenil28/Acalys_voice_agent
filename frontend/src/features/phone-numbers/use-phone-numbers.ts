"use client";

/**
 * Phone numbers store.
 *
 * Numbers outlive the page that created them, so they live in a
 * localStorage-backed external store — the same shape as the tools, squads,
 * and structured outputs stores.
 */

import { useCallback, useSyncExternalStore } from "react";
import type { AcalysPhoneNumber, PhoneNumberDraft } from "@/types/acalys-phone-number";

const STORAGE_KEY = "acalys.phone-numbers.v1";

const EMPTY: AcalysPhoneNumber[] = [];
let cache: AcalysPhoneNumber[] | null = null;
const listeners = new Set<() => void>();

function read(): AcalysPhoneNumber[] {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    cache = raw ? (JSON.parse(raw) as AcalysPhoneNumber[]) : EMPTY;
  } catch {
    // A corrupt entry just means starting from an empty list.
    cache = EMPTY;
  }
  return cache;
}

function write(next: AcalysPhoneNumber[]) {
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
function serverSnapshot(): AcalysPhoneNumber[] {
  return EMPTY;
}

const noopSubscribe = () => () => {};

export function usePhoneNumbers() {
  const numbers = useSyncExternalStore(subscribe, read, serverSnapshot);
  /** False until the client has read storage, so the empty state can't flash. */
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );

  const createNumber = useCallback((draft: PhoneNumberDraft) => {
    const number: AcalysPhoneNumber = {
      ...draft,
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    };
    write([number, ...read()]);
    return number;
  }, []);

  const updateNumber = useCallback((id: string, updates: Partial<PhoneNumberDraft>) => {
    write(read().map((n) => (n.id === id ? { ...n, ...updates } : n)));
  }, []);

  const deleteNumber = useCallback((id: string) => {
    write(read().filter((n) => n.id !== id));
  }, []);

  return { numbers, hydrated, createNumber, updateNumber, deleteNumber };
}
