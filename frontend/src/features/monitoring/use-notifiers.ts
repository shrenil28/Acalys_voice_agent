"use client";

/**
 * Reusable notifiers — the email addresses, webhooks and Slack channels a
 * monitor threshold can alert. Created inline from the monitor editor and shared
 * across every monitor, which is what makes them "reusable".
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

const STORAGE_KEY = "acalys.notifiers.v1";

export const NOTIFIER_KINDS = ["email", "webhook", "slack"] as const;

export type NotifierKind = (typeof NOTIFIER_KINDS)[number];

export const NOTIFIER_LABEL: Record<NotifierKind, string> = {
  email: "Email",
  webhook: "Webhook",
  slack: "Slack",
};

export const NOTIFIER_PLACEHOLDER: Record<NotifierKind, string> = {
  email: "alerts@example.com",
  webhook: "https://example.com/hooks/acalys",
  slack: "#ops-alerts",
};

export type NotifierHeader = { id: string; key: string; value: string };

export type NotifierDraft = {
  kind: NotifierKind;
  value: string;
  name?: string;
  timeoutSeconds?: number;
  authType?: string;
  headers?: NotifierHeader[];
};

export type Notifier = {
  id: string;
  kind: NotifierKind;
  value: string;
  name?: string;
  timeoutSeconds?: number;
  authType?: string;
  headers?: NotifierHeader[];
};

const EMPTY: Notifier[] = [];
let cache: Notifier[] | null = null;
const listeners = new Set<() => void>();

function normalize(raw: unknown): Notifier {
  const partial = (raw ?? {}) as Partial<Notifier>;
  return {
    id: partial.id ?? crypto.randomUUID(),
    kind: partial.kind ?? "email",
    value: partial.value ?? "",
    name: partial.name,
    timeoutSeconds: partial.timeoutSeconds,
    authType: partial.authType,
    headers: partial.headers,
  };
}

function read(): Notifier[] {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    cache = raw ? (JSON.parse(raw) as unknown[]).map(normalize) : EMPTY;
  } catch {
    cache = EMPTY;
  }
  return cache;
}

function write(next: Notifier[]) {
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

export function useNotifiers() {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    queueMicrotask(() => setHydrated(true));
  }, []);

  const notifiers = useSyncExternalStore(subscribe, read, () => EMPTY);

  const createNotifier = useCallback((kind: NotifierKind, value: string, name?: string) => {
    const notifier: Notifier = { id: crypto.randomUUID(), kind, value: value.trim(), name: name?.trim() };
    write([...read(), notifier]);
    return notifier;
  }, []);

  const addNotifier = useCallback((draft: NotifierDraft) => {
    const notifier: Notifier = {
      id: crypto.randomUUID(),
      kind: draft.kind,
      value: draft.value.trim(),
      name: draft.name?.trim(),
      timeoutSeconds: draft.timeoutSeconds,
      authType: draft.authType,
      headers: draft.headers,
    };
    write([...read(), notifier]);
    return notifier;
  }, []);

  const deleteNotifier = useCallback((id: string) => {
    write(read().filter((n) => n.id !== id));
  }, []);

  return { notifiers, hydrated, createNotifier, addNotifier, deleteNotifier };
}
