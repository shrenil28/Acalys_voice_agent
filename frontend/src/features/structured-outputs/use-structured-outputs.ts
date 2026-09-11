"use client";

/**
 * Structured outputs, read from and written to the platform.
 *
 * This replaced a localStorage-backed external store. The store was the right shape for a
 * prototype and the wrong shape for the product: an extraction definition is executed by a
 * background worker after a call ends, so a definition that exists only in one browser is a
 * definition that never runs. PostgreSQL is now the system of record, and this hook is a thin
 * cache over it.
 *
 * The surface is deliberately unchanged -- `outputs`, `hydrated`, `createOutput`,
 * `updateOutput`, `deleteOutput` -- so the page and the drawer did not have to be rewritten
 * around a new data shape. What changed is that the mutations are async, can fail, and report
 * why.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createStructuredOutput,
  deleteStructuredOutput,
  listStructuredOutputs,
  updateStructuredOutput,
  draftToWrite,
  type StructuredOutput,
} from "@/lib/api/structured-outputs";
import { AcalysApiError } from "@/lib/api/client";
import type { StructuredOutputDraft } from "@/types/acalys-structured-output";

export type StructuredOutputMutationResult =
  | { ok: true; output: StructuredOutput }
  | { ok: false; message: string; code?: string; needsSchemaOverride?: boolean };

/** The server's message when it has one, because it names the field that is actually wrong. */
function describe(error: unknown): { message: string; code?: string; needsSchemaOverride: boolean } {
  if (error instanceof AcalysApiError) {
    const details = error.details as Record<string, unknown> | undefined;
    const fieldMessages = details && typeof details === "object" && !Array.isArray(details)
      ? Object.entries(details)
        .filter(([, value]) => typeof value === "string")
        .map(([field, value]) => `${field}: ${value as string}`)
      : [];
    return {
      message: fieldMessages.length > 0 ? fieldMessages.join("\n") : error.message,
      code: error.code,
      needsSchemaOverride: error.code === "STRUCTURED_OUTPUT_SCHEMA_TYPE_CHANGE_REFUSED",
    };
  }
  return {
    message: error instanceof Error ? error.message : "Something went wrong. Please try again.",
    needsSchemaOverride: false,
  };
}

export function useStructuredOutputs() {
  const [outputs, setOutputs] = useState<StructuredOutput[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Survives unmount during an in-flight request, so a late response cannot set state on a
  // component that has gone away.
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const page = await listStructuredOutputs();
      if (!mounted.current) return;
      setOutputs(page.results);
      setLoadError(null);
    } catch (error) {
      if (!mounted.current) return;
      // An aborted request is a navigation, not a failure worth showing.
      if ((error as Error)?.name === "AbortError") return;
      setLoadError(describe(error).message);
    } finally {
      if (mounted.current) setHydrated(true);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);

  const createOutput = useCallback(async (draft: StructuredOutputDraft): Promise<StructuredOutputMutationResult> => {
    try {
      const created = await createStructuredOutput(draftToWrite(draft));
      setOutputs((current) => [created, ...current.filter((output) => output.id !== created.id)]);
      return { ok: true, output: created };
    } catch (error) {
      return { ok: false, ...describe(error) };
    }
  }, []);

  const updateOutput = useCallback(async (
    id: string,
    draft: StructuredOutputDraft,
    options: { schemaOverride?: boolean } = {},
  ): Promise<StructuredOutputMutationResult> => {
    try {
      const updated = await updateStructuredOutput(id, draftToWrite(draft), options);
      setOutputs((current) => current.map((output) => (output.id === id ? updated : output)));
      return { ok: true, output: updated };
    } catch (error) {
      return { ok: false, ...describe(error) };
    }
  }, []);

  const deleteOutput = useCallback(async (id: string): Promise<StructuredOutputMutationResult | null> => {
    // Removed optimistically: the row disappearing immediately is what the operator expects,
    // and a failure puts it back rather than leaving the list lying about what exists.
    const previous = outputs;
    setOutputs((current) => current.filter((output) => output.id !== id));
    try {
      await deleteStructuredOutput(id);
      return null;
    } catch (error) {
      setOutputs(previous);
      return { ok: false, ...describe(error) };
    }
  }, [outputs]);

  return useMemo(
    () => ({ outputs, hydrated, loadError, refresh, createOutput, updateOutput, deleteOutput }),
    [outputs, hydrated, loadError, refresh, createOutput, updateOutput, deleteOutput],
  );
}
