import { api } from "./client";
import type {
  AcalysKnowledgeBase,
  AcalysKnowledgeBaseDetail,
  KnowledgeBaseQueryResult,
} from "@/types/acalys-knowledge-base";

export const knowledgeBasesApi = {
  async list(signal?: AbortSignal): Promise<AcalysKnowledgeBase[]> {
    const bases: AcalysKnowledgeBase[] = [];
    let after: string | null = null;
    const cursors = new Set<string>();
    const seen = new Set<string>();
    do {
      const page: { items: AcalysKnowledgeBase[]; nextCursor: string | null } = await api.get(
        `/knowledge-bases?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`, { signal },
      );
      for (const row of page.items) {
        if (!seen.has(row.id)) { bases.push(row); seen.add(row.id); }
      }
      if (page.nextCursor && cursors.has(page.nextCursor)) throw new Error("Knowledge Base pagination did not advance.");
      after = page.nextCursor;
      if (after) cursors.add(after);
    } while (after);
    return bases;
  },

  get: (id: string, signal?: AbortSignal) =>
    api.get<AcalysKnowledgeBaseDetail>(`/knowledge-bases/${encodeURIComponent(id)}`, { signal }),

  create: (input: { name: string; description?: string; fileIds?: string[] }, key: string) =>
    api.postIdempotent<AcalysKnowledgeBase>("/knowledge-bases", input, key),

  update: (base: AcalysKnowledgeBase, patch: { name?: string; description?: string }) =>
    api.patch<AcalysKnowledgeBase>(`/knowledge-bases/${encodeURIComponent(base.id)}`, patch, `"${base.revision}"`),

  /** Exact-set replacement, matching the server's PUT contract. */
  replaceFiles: (base: AcalysKnowledgeBase, fileIds: string[]) =>
    api.put<AcalysKnowledgeBaseDetail>(
      `/knowledge-bases/${encodeURIComponent(base.id)}/files`, { fileIds }, `"${base.revision}"`),

  reindex: (base: AcalysKnowledgeBase) =>
    api.post<AcalysKnowledgeBase>(`/knowledge-bases/${encodeURIComponent(base.id)}/index`),

  query: (id: string, input: { query: string; topK?: number }) =>
    api.post<KnowledgeBaseQueryResult>(`/knowledge-bases/${encodeURIComponent(id)}/query`, input),

  remove: (base: AcalysKnowledgeBase) => api.delete(`/knowledge-bases/${encodeURIComponent(base.id)}`),

  /** The Query Tool edge: Assistants reach a Knowledge Base only through one of these. */
  toolReferences: (toolId: string, signal?: AbortSignal) =>
    api.get<{ items: Array<{ id: string; name: string; indexStatus: string; fileCount: number }> }>(
      `/tools/${encodeURIComponent(toolId)}/knowledge-bases`, { signal }),

  replaceToolReferences: (toolId: string, knowledgeBaseIds: string[]) =>
    api.put<{ items: Array<{ id: string; name: string; indexStatus: string; fileCount: number }> }>(
      `/tools/${encodeURIComponent(toolId)}/knowledge-bases`, { knowledgeBaseIds }),
};
