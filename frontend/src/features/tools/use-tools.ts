"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { AcalysTool } from "@/types/acalys-tool";
import {
  compareToolVersion,
  createTool as createToolRequest,
  deleteTool as deleteToolRequest,
  discardToolDraft as discardToolDraftRequest,
  exportToolVersion,
  getTool,
  getToolDraftDiff,
  listToolVersions,
  listTools,
  patchTool,
  publishTool as publishToolRequest,
  restoreToolVersion as restoreToolVersionRequest,
  type ToolDraftDiff,
  type ToolVersion,
  type ToolVersionComparison,
} from "@/lib/api/tools";

type PendingToolWrite = {
  patch: Partial<AcalysTool>;
  running: boolean;
  /** The write currently in flight, so a caller can wait for it rather than racing past it. */
  inflight: Promise<void> | null;
};

export type ToolsStore = {
  tools: AcalysTool[];
  hydrated: boolean;
  error: string | null;
  createTool: (name: string, apiType: string) => Promise<AcalysTool>;
  updateTool: (id: string, updates: Partial<AcalysTool>) => void;
  deleteTool: (id: string) => Promise<boolean>;
  publishTool: (id: string, metadata?: { name?: string; description?: string }) => Promise<boolean>;
  /** Immutable published history for one Tool, newest first. Loaded on demand. */
  listVersions: (id: string) => Promise<ToolVersion[]>;
  /** The caller's own unpublished draft, reviewed against the version that is current now. */
  loadDraftDiff: (id: string) => Promise<ToolDraftDiff | null>;
  /** What one published version changed relative to its predecessor. */
  loadVersionChanges: (id: string, versionId: string) => Promise<ToolVersionComparison | null>;
  /** Load a historical version into the caller's draft. Does not publish and does not move Current. */
  restoreVersion: (id: string, versionId: string) => Promise<boolean>;
  /** Throw away only the caller's draft, returning the editor to the published configuration. */
  discardDraft: (id: string) => Promise<boolean>;
  /** Download one immutable version as canonical JSON. */
  exportVersion: (id: string, versionId: string, label: string) => Promise<boolean>;
};

/** Server-backed Tool editor with optimistic, revision-fenced, serialized writes per Tool. */
export function useToolsStore(): ToolsStore {
  const [tools, setTools] = useState<AcalysTool[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const revisions = useRef(new Map<string, string>());
  const pending = useRef(new Map<string, PendingToolWrite>());

  const commit = useCallback((change: (current: AcalysTool[]) => AcalysTool[]) => setTools(change), []);

  useEffect(() => {
    const controller = new AbortController();
    void listTools(controller.signal).then((rows) => {
      if (controller.signal.aborted) return;
      commit(() => rows);
      setError(null);
      setHydrated(true);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : "Could not load Tools.");
      setHydrated(true);
    });
    return () => controller.abort();
  }, [commit]);

  const ensureRevision = useCallback(async (id: string): Promise<string | undefined> => {
    const known = revisions.current.get(id);
    if (known) return known;
    const current = await getTool(id);
    if (current.revision) revisions.current.set(id, current.revision);
    return current.revision;
  }, []);

  /**
   * Drain this Tool's queued autosave, and RESOLVE ONLY once nothing is still in flight.
   *
   * Awaiting an already-running write matters: publish, restore, discard and the publish review
   * all call this to make sure the server has the edits the user just typed. Returning early
   * while a write was in flight let the review be fetched against a draft the server had not
   * received yet, so the user reviewed one thing and published another.
   */
  const flush = useCallback(async (id: string): Promise<void> => {
    const state = pending.current.get(id);
    if (!state) return;
    if (state.running) {
      await state.inflight;
      // Edits that accumulated behind that write still have to go, so this is a loop rather
      // than a single wait.
      return flush(id);
    }
    if (Object.keys(state.patch).length === 0) return;

    state.running = true;
    const sent = state.patch;
    state.patch = {};
    let succeeded = false;
    const write = (async () => {
      try {
        const saved = await patchTool(id, sent, await ensureRevision(id));
        if (saved.revision) revisions.current.set(id, saved.revision);
        const later = pending.current.get(id)?.patch ?? {};
        commit((current) => current.map((tool) => tool.id === id ? { ...saved.tool, ...later, draft: true } : tool));
        setError(null);
        succeeded = true;
      } catch (cause) {
        const current = pending.current.get(id);
        if (current) current.patch = { ...sent, ...current.patch };
        // A precondition failure means this revision is no longer authoritative. The next
        // deliberate edit re-reads the Tool and obtains a fresh ETag before retrying.
        revisions.current.delete(id);
        setError(cause instanceof Error ? cause.message : "Could not save the Tool.");
      } finally {
        const current = pending.current.get(id);
        if (current) {
          current.running = false;
          current.inflight = null;
        }
      }
    })();
    state.inflight = write;
    await write;
    const current = pending.current.get(id);
    if (succeeded && current && Object.keys(current.patch).length > 0) await flush(id);
  }, [commit, ensureRevision]);

  const createTool = useCallback(async (name: string, apiType: string) => {
    try {
      const created = await createToolRequest(name, apiType, `webop_${crypto.randomUUID()}`);
      if (created.revision) revisions.current.set(created.tool.id, created.revision);
      commit((current) => [created.tool, ...current]);
      setError(null);
      return created.tool;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create the Tool.");
      throw cause;
    }
  }, [commit]);

  const updateTool = useCallback((id: string, updates: Partial<AcalysTool>) => {
    const body = Object.fromEntries(Object.entries(updates).filter(([key]) => (
      !["id", "apiType", "version", "draft", "createdAt", "latestVersion"].includes(key)
    ))) as Partial<AcalysTool>;
    if (Object.keys(body).length === 0) return;
    commit((current) => current.map((tool) => tool.id === id ? { ...tool, ...body, draft: true } : tool));
    const state = pending.current.get(id) ?? { patch: {}, running: false, inflight: null };
    state.patch = { ...state.patch, ...body };
    pending.current.set(id, state);
    setError(null);
    void flush(id);
  }, [commit, flush]);

  const publishTool = useCallback(async (id: string, metadata?: { name?: string; description?: string }) => {
    try {
      await flush(id);
      const state = pending.current.get(id);
      if (state?.running || Object.keys(state?.patch ?? {}).length > 0) {
        setError("Wait for pending Tool changes to finish saving before publishing.");
        return false;
      }
      const published = await publishToolRequest(id, await ensureRevision(id), metadata);
      if (published.revision) revisions.current.set(id, published.revision);
      commit((current) => current.map((tool) => tool.id === id ? published.tool : tool));
      setError(null);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not publish the Tool.");
      return false;
    }
  }, [commit, ensureRevision, flush]);

  const deleteTool = useCallback(async (id: string) => {
    try {
      await flush(id);
      const state = pending.current.get(id);
      if (state?.running || Object.keys(state?.patch ?? {}).length > 0) {
        setError("Wait for pending Tool changes to finish saving before deleting.");
        return false;
      }
      await deleteToolRequest(id, await ensureRevision(id));
      pending.current.delete(id);
      revisions.current.delete(id);
      commit((current) => current.filter((tool) => tool.id !== id));
      setError(null);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete the Tool.");
      return false;
    }
  }, [commit, ensureRevision, flush]);

  /**
   * Read-only history/diff loads. These never touch the optimistic cache or the revision map:
   * a failure here must leave the editor exactly as it was, showing an error rather than
   * pretending the Tool changed.
   */
  const listVersions = useCallback(async (id: string) => {
    try {
      const versions = await listToolVersions(id);
      setError(null);
      return versions;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load version history.");
      return [];
    }
  }, []);

  const loadDraftDiff = useCallback(async (id: string) => {
    try {
      // Autosaves are flushed first, or the review would describe a draft the server has not
      // been told about yet and the user would publish something they never saw.
      await flush(id);
      const diff = await getToolDraftDiff(id);
      setError(null);
      return diff;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load pending changes.");
      return null;
    }
  }, [flush]);

  const loadVersionChanges = useCallback(async (id: string, versionId: string) => {
    try {
      const comparison = await compareToolVersion(id, versionId);
      setError(null);
      return comparison;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load the changes for that version.");
      return null;
    }
  }, []);

  const restoreVersion = useCallback(async (id: string, versionId: string) => {
    try {
      // Restore replaces the caller's draft wholesale, so any queued autosave must land first
      // or it would be applied on top of the restored configuration afterwards.
      await flush(id);
      const state = pending.current.get(id);
      if (state?.running || Object.keys(state?.patch ?? {}).length > 0) {
        setError("Wait for pending Tool changes to finish saving before restoring a version.");
        return false;
      }
      const restored = await restoreToolVersionRequest(id, versionId, await ensureRevision(id));
      if (restored.revision) revisions.current.set(id, restored.revision);
      commit((current) => current.map((tool) => tool.id === id ? restored.tool : tool));
      setError(null);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not restore that version.");
      return false;
    }
  }, [commit, ensureRevision, flush]);

  const discardDraft = useCallback(async (id: string) => {
    try {
      // Queued edits are dropped rather than flushed: the user asked for them to be thrown away,
      // and sending them first would recreate the draft the server is about to delete.
      pending.current.delete(id);
      const discarded = await discardToolDraftRequest(id, await ensureRevision(id));
      if (discarded.revision) revisions.current.set(id, discarded.revision);
      commit((current) => current.map((tool) => tool.id === id ? discarded.tool : tool));
      setError(null);
      return true;
    } catch (cause) {
      // The revision is no longer trustworthy after a failed discard, so the next write re-reads.
      revisions.current.delete(id);
      setError(cause instanceof Error ? cause.message : "Could not discard your changes.");
      return false;
    }
  }, [commit, ensureRevision]);

  const exportVersion = useCallback(async (id: string, versionId: string, label: string) => {
    try {
      const snapshot = await exportToolVersion(id, versionId);
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = `tool-${id}-${label}.json`;
      anchor.click();
      URL.revokeObjectURL(href);
      setError(null);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not export that version.");
      return false;
    }
  }, []);

  return {
    tools, hydrated, error, createTool, updateTool, deleteTool, publishTool,
    listVersions, loadDraftDiff, loadVersionChanges, restoreVersion, discardDraft, exportVersion,
  };
}

export const ToolsContext = createContext<ToolsStore | null>(null);

export function useTools(): ToolsStore {
  const store = useContext(ToolsContext);
  if (!store) throw new Error("useTools must be used inside <ToolsProvider>");
  return store;
}
