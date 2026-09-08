"use client";

/**
 * Files store, backed by the dashboard API.
 *
 * This replaces a `localStorage`-backed store that kept file metadata in the browser.
 * PostgreSQL is authoritative now: nothing here persists, and a reload shows what the
 * server has rather than what this tab remembered.
 *
 * Two behaviours the previous store did not need:
 *
 *  - **Stale-request protection.** A list load that started before a mutation must not
 *    overwrite the result of that mutation, so each load carries the generation it began
 *    in and reloads instead of applying an answer that is already out of date.
 *  - **Settling.** Ingestion is asynchronous, so a file arrives `uploaded` and becomes
 *    `ready` or `failed` later. While any row is still moving, the list is re-read on a
 *    timer; the timer stops as soon as everything is terminal, so an idle page is idle.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { filesApi } from "@/lib/api/files";
import { AcalysApiError, messageOf } from "@/lib/api/client";
import { isFileSettling, type AcalysFile, type PendingUpload } from "@/types/acalys-file";

const SETTLE_POLL_MS = 2_000;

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

export function useFiles() {
  const [files, setFiles] = useState<AcalysFile[]>([]);
  const [pending, setPending] = useState<PendingUpload[]>([]);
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
    filesApi.list(controller.signal).then((rows) => {
      if (controller.signal.aborted) return;
      // A mutation landed while this load was in flight; its answer is authoritative.
      if (generation !== mutationGeneration.current) { reload(); return; }
      setFiles(rows);
      setHydrated(true);
      setError((current) => (current?.source === "action" ? current : null));
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setHydrated(true);
      setError({ message: messageOf(cause), source: "load" });
    });
    return () => controller.abort();
  }, [reloadToken, reload]);

  const settling = useMemo(() => files.some(isFileSettling), [files]);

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
        // A revision conflict means this tab is behind; re-read rather than guess. The
        // reload must not erase the message that says why the action failed.
        if (cause instanceof AcalysApiError && cause.status === 412) reload();
      }
      throw cause;
    } finally {
      mutationGeneration.current += 1;
      if (alive.current) setWorking(false);
    }
  }, [reload]);

  /**
   * Uploads files one at a time, showing each as pending until the server has its bytes.
   *
   * Sequential rather than parallel: a multi-file drop of large documents in parallel
   * competes for the same upload bandwidth and makes every file slower to finish, and the
   * first failure in a parallel batch is harder to attribute.
   */
  const addFiles = useCallback(async (selected: readonly File[]) => {
    if (selected.length === 0) return;
    const queued: PendingUpload[] = selected.map((file) => ({
      clientId: `up_${crypto.randomUUID()}`,
      name: file.name,
      sizeBytes: file.size,
      error: null,
    }));
    setPending((current) => [...queued, ...current]);
    setError(null);

    for (const [index, file] of selected.entries()) {
      const entry = queued[index]!;
      // A stable key per file, so a retried request cannot create a second File.
      const idempotencyKey = `upload_${entry.clientId}`;
      try {
        mutationGeneration.current += 1;
        const created = await filesApi.upload(file, idempotencyKey);
        if (!alive.current) return;
        setFiles((rows) => [created, ...rows.filter((row) => row.id !== created.id)]);
        setPending((rows) => rows.filter((row) => row.clientId !== entry.clientId));
      } catch (cause) {
        if (!alive.current) return;
        // The failure stays attached to the file it belongs to, so a batch with one bad
        // document still shows which one, rather than one banner for the whole drop.
        const message = messageOf(cause);
        setPending((rows) => rows.map((row) => row.clientId === entry.clientId ? { ...row, error: message } : row));
      } finally {
        mutationGeneration.current += 1;
      }
    }
    reload();
  }, [reload]);

  const dismissPending = useCallback((clientId: string) => {
    setPending((rows) => rows.filter((row) => row.clientId !== clientId));
  }, []);

  const deleteFile = useCallback((file: AcalysFile) =>
    mutate(() => filesApi.remove(file), () =>
      // Removed from the list immediately: the server has already taken it out of every
      // read path, and the storage purge that follows is not something to wait on.
      setFiles((rows) => rows.filter((row) => row.id !== file.id))), [mutate]);

  const retryFile = useCallback((file: AcalysFile) =>
    mutate(() => filesApi.retry(file), (row) =>
      setFiles((rows) => rows.map((item) => item.id === row.id ? row : item))), [mutate]);

  const renameFile = useCallback((file: AcalysFile, name: string) =>
    mutate(() => filesApi.rename(file, name), (row) =>
      setFiles((rows) => rows.map((item) => item.id === row.id ? row : item))), [mutate]);

  return {
    files, pending, hydrated, error: error?.message ?? null, working, settling,
    reload, addFiles, dismissPending, deleteFile, retryFile, renameFile,
    clearError: useCallback(() => setError(null), []),
  };
}
