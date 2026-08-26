"use client";

/**
 * Reusable notifiers — the email addresses, webhooks and Slack channels a
 * monitor threshold can alert. Created inline from the monitor editor and shared
 * across every monitor, which is what makes them "reusable".
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  persisted,
  persistedArray,
  persistedObject,
  sanitizeForStorage,
  sanitizeStoredEntry,
} from "@/lib/secret-safe-storage";

/**
 * Exactly what this store may put in browser storage.
 *
 * Declared rather than inferred, so a field added to `Notifier` without being added here is
 * NOT persisted. For storage that must never hold secrets, an unforeseen field failing closed
 * is the safe direction -- persisting whatever happens to be on the object is how an
 * Authorization header's value got here in the first place.
 */
const PERSISTABLE_NOTIFIERS = persistedArray(
  persistedObject({
    id: persisted,
    kind: persisted,
    // The delivery destination. Not a secret, and losing it would break delivery.
    value: persisted,
    name: persisted,
    timeoutSeconds: persisted,
    authType: persisted,
    // Header records may persist; the values they carry are still scrubbed by name after.
    headers: persistedArray(persistedObject({ id: persisted, key: persisted, value: persisted })),
  }),
);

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

/**
 * Sanitized before anything can read it.
 *
 * Notifier delivery headers are user-supplied names and values, so an `Authorization` header
 * put a bearer token into browser storage in plaintext -- the same defect the settings store
 * had, in a store the settings boundary does not reach. Cleaning happens here, at the read
 * path, so an unsanitized value is never returned to a caller.
 */
function read(): Notifier[] {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      cache = EMPTY;
      return cache;
    }
    const action = sanitizeStoredEntry(raw);
    if (action.kind === "remove") {
      window.localStorage.removeItem(STORAGE_KEY);
      cache = EMPTY;
      return cache;
    }
    const clean = action.kind === "rewrite" ? action.raw : raw;
    if (action.kind === "rewrite") {
      try {
        window.localStorage.setItem(STORAGE_KEY, clean);
      } catch {
        // A full or read-only store cannot accept the rewrite. The sanitized value is still
        // good and is what this session uses; letting this throw would drop into the outer
        // catch and empty the list, losing every notifier over a failed cleanup write.
      }
    }
    cache = (JSON.parse(clean) as unknown[]).map(normalize);
  } catch {
    cache = EMPTY;
  }
  return cache;
}

function write(next: Notifier[]) {
  cache = next;
  // Sanitized on the way out too, so a header carrying a token cannot be persisted at all.
  // The in-memory list keeps what the user typed for this session; only storage is stripped.
  const { value, removed, undeclared } = sanitizeForStorage(next, PERSISTABLE_NOTIFIERS);
  if (undeclared.length > 0 && process.env.NODE_ENV !== "production") {
    // A field silently not persisted is a bug in the declaration above, and finding it in
    // development beats finding it as a notifier setting that does not survive a reload.
    console.error(
      `Notifier fields not persisted because they are not declared persistable: ${undeclared.join(", ")}`,
    );
  }
  if (removed.length > 0 && process.env.NODE_ENV !== "production") {
    console.error(
      `Refusing to persist secret-bearing notifier fields to browser storage: ${removed.join(", ")}`,
    );
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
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
