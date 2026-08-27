"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { AcalysTool } from "@/types/acalys-tool";
import { createTool as createToolRequest, deleteTool as deleteToolRequest, getTool, listTools, patchTool, publishTool as publishToolRequest } from "@/lib/api/tools";

type PendingToolWrite = { patch: Partial<AcalysTool>; running: boolean };

export type ToolsStore = {
  tools: AcalysTool[];
  hydrated: boolean;
  error: string | null;
  createTool: (name: string, apiType: string) => Promise<AcalysTool>;
  updateTool: (id: string, updates: Partial<AcalysTool>) => void;
  deleteTool: (id: string) => Promise<boolean>;
  publishTool: (id: string) => Promise<boolean>;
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

  const flush = useCallback(async (id: string): Promise<void> => {
    const state = pending.current.get(id);
    if (!state || state.running || Object.keys(state.patch).length === 0) return;
    state.running = true;
    const sent = state.patch;
    state.patch = {};
    let succeeded = false;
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
      if (current) current.running = false;
      if (succeeded && current && Object.keys(current.patch).length > 0) void flush(id);
    }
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
    const state = pending.current.get(id) ?? { patch: {}, running: false };
    state.patch = { ...state.patch, ...body };
    pending.current.set(id, state);
    setError(null);
    void flush(id);
  }, [commit, flush]);

  const publishTool = useCallback(async (id: string) => {
    try {
      await flush(id);
      const state = pending.current.get(id);
      if (state?.running || Object.keys(state?.patch ?? {}).length > 0) {
        setError("Wait for pending Tool changes to finish saving before publishing.");
        return false;
      }
      const published = await publishToolRequest(id, await ensureRevision(id));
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

  return { tools, hydrated, error, createTool, updateTool, deleteTool, publishTool };
}

export const ToolsContext = createContext<ToolsStore | null>(null);

export function useTools(): ToolsStore {
  const store = useContext(ToolsContext);
  if (!store) throw new Error("useTools must be used inside <ToolsProvider>");
  return store;
}
