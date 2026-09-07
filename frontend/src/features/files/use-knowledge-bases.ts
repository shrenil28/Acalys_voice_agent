"use client";

/**
 * Knowledge Bases store, backed by the dashboard API.
 *
 * Same shape as `useFiles`: server-authoritative, stale-request protected, and polling only
 * while something is actually indexing.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { knowledgeBasesApi } from "@/lib/api/knowledge-bases";
import { AcalysApiError, messageOf } from "@/lib/api/client";
import {
  isKnowledgeBaseSettling,
  type AcalysKnowledgeBase,
  type AcalysKnowledgeBaseDetail,
} from "@/types/acalys-knowledge-base";

const SETTLE_POLL_MS = 2_500;

function toSummary(detail: AcalysKnowledgeBaseDetail): AcalysKnowledgeBase {
  const summary: AcalysKnowledgeBase & { files?: unknown } = { ...detail };
  delete summary.files;
  return summary;
}

/**
 * Errors carry where they came from.
 *
 * A background list reload used to clear the error state unconditionally, which meant a
 * failed action's explanation vanished the moment the next poll succeeded -- the user saw
 * their rename or delete do nothing, with no reason left on screen. A successful load now
 * clears only the error that a load produced; an action's error survives until it is
 * dismissed or another action replaces it.
 */
type StoreError = { message: string; source: "load" | "action" };

export function useKnowledgeBases() {
  const [bases, setBases] = useState<AcalysKnowledgeBase[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [error, setError] = useState<StoreError | null>(null);
  const [working, setWorking] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const alive = useRef(false);
  const mutationGeneration = useRef(0);

  const reload = useCallback(() => setReloadToken((value) => value + 1), []);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const generation = mutationGeneration.current;
    knowledgeBasesApi.list(controller.signal).then((rows) => {
      if (controller.signal.aborted) return;
      if (generation !== mutationGeneration.current) { reload(); return; }
      setBases(rows);
      setHydrated(true);
      setError((current) => (current?.source === "action" ? current : null));
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setHydrated(true);
      setError({ message: messageOf(cause), source: "load" });
    });
    return () => controller.abort();
  }, [reloadToken, reload]);

  const settling = useMemo(() => bases.some(isKnowledgeBaseSettling), [bases]);

  useEffect(() => {
    if (!settling) return;
    const timer = setInterval(reload, SETTLE_POLL_MS);
    return () => clearInterval(timer);
  }, [settling, reload]);

  const mutate = useCallback(async <T,>(operation: () => Promise<T>, apply: (value: T) => void): Promise<T> => {
    mutationGeneration.current += 1;
    setWorking(true);
    setError(null);
    try {
      const value = await operation();
      if (alive.current) apply(value);
      return value;
    } catch (cause) {
      if (alive.current) {
        setError({ message: messageOf(cause), source: "action" });
        if (cause instanceof AcalysApiError && cause.status === 412) reload();
      }
      throw cause;
    } finally {
      mutationGeneration.current += 1;
      if (alive.current) setWorking(false);
    }
  }, [reload]);

  const upsert = useCallback((row: AcalysKnowledgeBase) =>
    setBases((rows) => {
      const index = rows.findIndex((item) => item.id === row.id);
      if (index === -1) return [row, ...rows];
      const next = [...rows];
      next[index] = row;
      return next;
    }), []);

  const createBase = useCallback((input: { name: string; description?: string; fileIds?: string[] }) =>
    mutate(() => knowledgeBasesApi.create(input, `kb_${crypto.randomUUID()}`), upsert), [mutate, upsert]);

  const updateBase = useCallback((base: AcalysKnowledgeBase, patch: { name?: string; description?: string }) =>
    mutate(() => knowledgeBasesApi.update(base, patch), upsert), [mutate, upsert]);

  const replaceFiles = useCallback((base: AcalysKnowledgeBase, fileIds: string[]) =>
    // The detail response carries the membership too; the list only stores the summary,
    // and the open panel re-reads its own detail from the bumped revision.
    mutate(() => knowledgeBasesApi.replaceFiles(base, fileIds),
      (detail: AcalysKnowledgeBaseDetail) => upsert(toSummary(detail))), [mutate, upsert]);

  const reindex = useCallback((base: AcalysKnowledgeBase) =>
    mutate(() => knowledgeBasesApi.reindex(base), upsert), [mutate, upsert]);

  const deleteBase = useCallback((base: AcalysKnowledgeBase) =>
    mutate(() => knowledgeBasesApi.remove(base), () =>
      setBases((rows) => rows.filter((row) => row.id !== base.id))), [mutate]);

  return {
    bases, hydrated, error: error?.message ?? null, working, settling, reload,
    createBase, updateBase, replaceFiles, reindex, deleteBase,
    clearError: useCallback(() => setError(null), []),
  };
}
