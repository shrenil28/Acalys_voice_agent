"use client";

/**
 * Editing state for an Assistant's Acalys Runtime Server configuration.
 *
 * The controls this backs were previously local `useState` that accepted input and threw it
 * away on unmount. Everything here is server-backed: the draft is the source of truth, and
 * nothing is considered saved until the API says so.
 *
 * Runtime Server configuration is VERSIONED Assistant behaviour, so saving writes to the
 * caller's draft and only takes effect on publish. That is deliberately different from the
 * platform-event destination, which applies immediately.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchAssistantRuntimeServer,
  updateAssistantRuntimeServer,
  type RuntimeServerConfig,
  type RuntimeServerPatch,
} from "@/lib/api/assistants";

export type RuntimeServerStatus =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "saveFailed"; message: string; conflict: boolean };

/** Stable comparison for dirty detection; key order must not read as a change. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function useRuntimeServer(assistantId: string) {
  const [status, setStatus] = useState<RuntimeServerStatus>({ kind: "loading" });
  const [config, setConfig] = useState<RuntimeServerConfig | null>(null);
  const [saved, setSaved] = useState<RuntimeServerConfig | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const revisionRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    const load = async () => {
      try {
        const result = await fetchAssistantRuntimeServer(assistantId, controller.signal);
        if (disposed) return;
        revisionRef.current = result.revision;
        setConfig(result.assistant.runtimeServer);
        setSaved(result.assistant.runtimeServer);
        setStatus({ kind: "ready" });
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        setStatus({
          kind: "error",
          message: error instanceof Error ? error.message : "Could not load Runtime Server settings.",
        });
      }
    };
    void load();
    return () => { disposed = true; controller.abort(); };
  }, [assistantId, reloadToken]);

  const dirty = useMemo(
    () => config !== null && saved !== null && canonical(config) !== canonical(saved),
    [config, saved],
  );

  const update = useCallback((patch: Partial<RuntimeServerConfig>) => {
    setConfig((current) => (current ? { ...current, ...patch } : current));
    // A pending edit clears a previous outcome so stale "Saved"/error text cannot linger
    // over controls the user has since changed.
    setStatus((current) =>
      current.kind === "saved" || current.kind === "saveFailed" ? { kind: "ready" } : current,
    );
  }, []);

  const reset = useCallback(() => {
    setConfig(saved);
    setStatus({ kind: "ready" });
  }, [saved]);

  const reload = useCallback(() => {
    setStatus({ kind: "loading" });
    setReloadToken((token) => token + 1);
  }, []);

  const save = useCallback(async () => {
    if (!config) return;
    setStatus({ kind: "saving" });
    try {
      // The whole configuration is sent rather than a computed delta: the server merges
      // section by section, and sending only what changed would make the request depend on
      // client-side diffing that the server cannot verify.
      const patch: RuntimeServerPatch = {
        url: config.url,
        timeoutSeconds: config.timeoutSeconds,
        messages: config.messages,
        credentialId: config.credentialId,
        headers: config.headers,
        retryPolicy: config.retryPolicy,
        networkPolicy: config.networkPolicy,
        encryptionPolicy: config.encryptionPolicy,
      };
      const result = await updateAssistantRuntimeServer(assistantId, patch, revisionRef.current);
      revisionRef.current = result.revision;
      setConfig(result.assistant.runtimeServer);
      setSaved(result.assistant.runtimeServer);
      setStatus({ kind: "saved" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not save Runtime Server settings.";
      // A precondition failure means someone else edited this Assistant meanwhile; the user
      // must reload rather than retry over the top of their change.
      const conflict = (error as { status?: number })?.status === 412;
      setStatus({ kind: "saveFailed", message, conflict });
    }
  }, [assistantId, config]);

  return { status, config, dirty, update, reset, reload, save };
}
