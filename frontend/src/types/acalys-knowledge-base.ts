import type { AcalysFileStatus } from "./acalys-file";

/**
 * Knowledge Bases: named groups of Files that a Query Tool can search.
 *
 * An Assistant never references one of these directly. It references a Query Tool, and the
 * Query Tool references Knowledge Bases -- the same chain the backend enforces:
 * File -> Knowledge Base -> Query Tool -> Assistant.
 */

export type KnowledgeBaseIndexStatus = "empty" | "stale" | "indexing" | "ready" | "failed";

export type AcalysKnowledgeBase = {
  id: string;
  name: string;
  description: string;
  status: "active" | "deleted";
  revision: number;
  fileCount: number;
  indexStatus: KnowledgeBaseIndexStatus;
  indexedChunkCount: number;
  lastIndexedAt: string | null;
  indexErrorCode: string | null;
  indexErrorMessage: string | null;
  /** Reported by the server, never chosen here: it is frozen at creation. */
  embedding: { provider: string; model: string; dimensions: number };
  createdAt: string;
  updatedAt: string;
};

export type KnowledgeBaseMember = {
  id: string;
  name: string;
  status: AcalysFileStatus;
  sizeBytes: number | null;
  mimeType: string;
  chunkCount: number | null;
  /** The file changed since this Knowledge Base last indexed it. */
  indexStale: boolean;
};

export type AcalysKnowledgeBaseDetail = AcalysKnowledgeBase & { files: KnowledgeBaseMember[] };

export type KnowledgeBaseQueryHit = {
  fileId: string;
  fileName: string;
  chunkIndex: number;
  content: string;
  score: number;
  pageStart: number | null;
  pageEnd: number | null;
};

export type KnowledgeBaseQueryResult = {
  results: KnowledgeBaseQueryHit[];
  scannedChunks: number;
  truncated: boolean;
};

export const INDEX_STATUS_LABELS: Record<KnowledgeBaseIndexStatus, string> = {
  empty: "No files",
  stale: "Needs indexing",
  indexing: "Indexing",
  ready: "Ready",
  failed: "Index failed",
};

/** Whether the index is still moving and the row should keep being polled. */
export function isKnowledgeBaseSettling(base: AcalysKnowledgeBase): boolean {
  return base.indexStatus === "indexing";
}
