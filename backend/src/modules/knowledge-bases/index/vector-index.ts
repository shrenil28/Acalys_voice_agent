import type { EmbeddingVector } from "../embeddings/embedding-provider.js";

/**
 * The vector-search boundary.
 *
 * Retrieval asks for "the nearest chunks in this file set" and does not learn whether the
 * answer came from an approximate index or an exact scan. That matters because the two are
 * a deployment property, not a product one: `pgvector` may or may not be present, and the
 * Files domain must behave the same either way.
 *
 * Both implementations read from the same `file_chunk_embeddings` rows, so switching
 * backends never requires re-embedding a document.
 */

export type VectorSearchRequest = {
  readonly orgId: string;
  /** The Knowledge Base: which files to search. Always joined against `org_id`. */
  readonly fileIds: readonly string[];
  readonly modelKey: string;
  readonly dimensions: number;
  readonly query: EmbeddingVector;
  readonly topK: number;
  readonly minScore?: number;
  /** Optional allowlisted narrowing; see `RetrievalFilters`. */
  readonly filters?: RetrievalFilters;
};

/**
 * Filters are an allowlist of typed fields, never a caller-supplied predicate.
 *
 * Every one of these becomes a parameterized comparison against a column. There is
 * deliberately no free-form filter expression: it would be a SQL-injection surface and an
 * unbounded-query surface at the same time, on a path that runs per Assistant turn.
 */
export type RetrievalFilters = {
  /** Canonical media types, e.g. `application/pdf`. Matched exactly. */
  readonly mimeTypes?: readonly string[];
  readonly createdAfter?: Date;
  readonly createdBefore?: Date;
  /**
   * Caps how many chunks any single file may contribute, so one long document cannot
   * crowd out every other source in the set. Diversity matters for retrieval quality:
   * eight chunks from one page answer worse than eight chunks from eight places.
   */
  readonly maxChunksPerFile?: number;
};

export type VectorSearchHit = {
  readonly fileId: string;
  readonly fileName: string;
  readonly chunkIndex: number;
  readonly content: string;
  readonly score: number;
  readonly pageStart: number | null;
  readonly pageEnd: number | null;
};

export type VectorSearchResult = {
  readonly hits: readonly VectorSearchHit[];
  readonly scannedChunks: number;
  /** True when a bound stopped the search before the whole set was compared. */
  readonly truncated: boolean;
};

export abstract class VectorIndex {
  /** Reported in diagnostics so an operator can see which path is live. */
  abstract readonly kind: "exact" | "pgvector";
  /** Whether search cost is sublinear in corpus size. */
  abstract readonly approximate: boolean;

  abstract search(request: VectorSearchRequest): Promise<VectorSearchResult>;

  /**
   * Called after a file's embeddings are written, so an index that keeps its own copy can
   * catch up. A no-op for the exact backend, which reads the source rows directly.
   */
  abstract synchronize(orgId: string, fileId: string, processingVersion: number, modelKey: string): Promise<void>;

  /** Called when a file's chunks are discarded. */
  abstract forget(orgId: string, fileId: string): Promise<void>;
}
