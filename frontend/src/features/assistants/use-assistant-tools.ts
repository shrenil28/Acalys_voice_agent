"use client";

/**
 * The Assistant's Tools tab, against the real API.
 *
 * The tab used to list a hardcoded catalogue and keep attachments in component state, so the
 * tools on offer were not the organization's tools and attaching one changed nothing the
 * server would ever see. Both halves are loaded and saved here.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchAssistantToolBindings,
  listTools,
  listToolVersions,
  replaceAssistantToolBindings,
  type AssistantToolBinding,
  type AssistantToolBindingInput,
  type DashboardTool,
  type ToolVersionSummary,
} from "@/lib/api/tools";

export type AssistantToolsState = {
  /** The organization's Tools, for the "add tool" list. */
  catalogue: DashboardTool[];
  /** What this Assistant currently uses. */
  bindings: AssistantToolBinding[];
  loading: boolean;
  loadError: string | null;
  saveError: string | null;
  saving: boolean;
  /** Published versions per Tool, populated on demand. */
  versionsByTool: Record<string, ToolVersionSummary[]>;
  /** Load one Tool's versions. Called when its version menu opens; cached after the first. */
  loadVersions: (toolId: string) => void;
  /** Replace the whole set. Returns false when the server rejected it. */
  save: (next: AssistantToolBindingInput[]) => Promise<boolean>;
  reload: () => void;
};

function message(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function useAssistantTools(assistantId: string | null): AssistantToolsState {
  const [catalogue, setCatalogue] = useState<DashboardTool[]>([]);
  const [bindings, setBindings] = useState<AssistantToolBinding[]>([]);
  const [revision, setRevision] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [versionsByTool, setVersionsByTool] = useState<Record<string, ToolVersionSummary[]>>({});
  const requestedVersions = useRef(new Set<string>());

  /**
   * Versions are fetched per Tool, when its menu is opened.
   *
   * Loading them for every Tool up front would be one request per Tool on every visit to the
   * tab, to populate menus almost none of which get opened. The guard makes a reopened menu
   * free rather than refetching.
   */
  const loadVersions = useCallback((toolId: string) => {
    if (requestedVersions.current.has(toolId)) return;
    requestedVersions.current.add(toolId);
    listToolVersions(toolId)
      .then((versions) => setVersionsByTool((current) => ({ ...current, [toolId]: versions })))
      .catch(() => {
        // Leave the menu with just the follow-the-tool entry and allow a later retry: an
        // unreachable version list must not stop the attachment being edited.
        requestedVersions.current.delete(toolId);
      });
  }, []);

  useEffect(() => {
    if (!assistantId) {
      setCatalogue([]);
      setBindings([]);
      setRevision(undefined);
      return;
    }

    const controller = new AbortController();
    let disposed = false;
    setLoading(true);
    setLoadError(null);

    // Both together: the tab cannot render an attachment without the Tool it names, so a
    // partial load would show attachments as unknown rows.
    Promise.all([listTools(controller.signal), fetchAssistantToolBindings(assistantId, controller.signal)])
      .then(([tools, attached]) => {
        if (disposed) return;
        setCatalogue(tools);
        setBindings(attached.bindings);
        setRevision(attached.revision);
      })
      .catch((error: unknown) => {
        if (disposed || controller.signal.aborted) return;
        setLoadError(message(error, "Could not load Tools."));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [assistantId, reloadToken]);

  /**
   * Save the whole set.
   *
   * The server's response replaces local state rather than the caller's input being kept: a
   * `latest` binding resolves to whichever version is current, which only the server knows,
   * so echoing the request back would show a resolved version that may be wrong.
   */
  const save = useCallback(
    async (next: AssistantToolBindingInput[]): Promise<boolean> => {
      if (!assistantId) return false;
      setSaving(true);
      setSaveError(null);
      try {
        const result = await replaceAssistantToolBindings(assistantId, next, revision);
        setBindings(result.bindings);
        setRevision(result.revision);
        return true;
      } catch (error) {
        setSaveError(message(error, "Could not save the Assistant's Tools."));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [assistantId, revision],
  );

  return {
    catalogue,
    bindings,
    versionsByTool,
    loadVersions,
    loading,
    loadError,
    saveError,
    saving,
    save,
    reload: () => setReloadToken((token) => token + 1),
  };
}
