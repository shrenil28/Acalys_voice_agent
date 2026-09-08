import { Injectable } from "@nestjs/common";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { files } from "../../common/db/schema.js";
import { EmbeddingProvider, normalizeVector } from "./embeddings/embedding-provider.js";
import { newId } from "../../common/security/ids.js";
import { EmbeddingCredentialService } from "./embeddings/embedding-credential.service.js";
import { ProviderUsageService, usageAccountOf } from "../usage/provider-usage.service.js";
import { ProviderQuotaService } from "../usage/provider-quota.service.js";
import { VectorIndex } from "./index/vector-index.js";
import type { QueryKnowledgeBase } from "./knowledge-base.schemas.js";

/**
 * Retrieval over a Knowledge Base, where a Knowledge Base is a set of Files.
 *
 * **This is the service the deferred runtime-RAG slice consumes.** It takes an
 * organization, a file set and a query string, and returns scored chunks with their source
 * metadata. It knows nothing about HTTP, Tools, Assistants, Calls or the realtime runtime,
 * so wiring it into `RuntimeSession` later requires no change here.
 *
 * ### Tenancy is structural, not a validation step
 *
 * The file set arrives from a Query Tool's JSON configuration, which no foreign key can
 * constrain. Isolation therefore does not rest on validating those ids: every query joins
 * `files` on `org_id` and filters `deleted_at IS NULL`, so a file id belonging to another
 * organization -- however it reached that configuration -- matches no row and contributes
 * no chunk. {@link resolveFileSet} exists to give the caller a clear answer, not to be the
 * thing that prevents the leak.
 *
 * ### Which search backend answers
 *
 * Scoring belongs to {@link VectorIndex}, not here, because it is a deployment property:
 * `pgvector` gives sublinear HNSW search where the extension exists, and a bounded exact
 * scan is used where it does not. Both read the same stored vectors, so the choice never
 * requires re-embedding a document, and the response reports which one answered -- exact
 * and approximate results legitimately differ, and a caller comparing them deserves to
 * know why.
 *
 * This service owns the part that must not vary between them: resolving which files the
 * caller may actually search.
 */

export type RetrievedChunk = {
  readonly fileId: string;
  readonly fileName: string;
  readonly chunkIndex: number;
  readonly content: string;
  readonly score: number;
  readonly pageStart: number | null;
  readonly pageEnd: number | null;
};

export type RetrievalResult = {
  readonly results: readonly RetrievedChunk[];
  readonly scannedChunks: number;
  /** True when a bound stopped the search before the whole set was compared. */
  readonly truncated: boolean;
  /** Which backend answered. Exact and approximate results differ, so callers can tell. */
  readonly index: "exact" | "pgvector";
  /** Files named in the request that are not searchable, and why. */
  readonly unavailableFiles: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
};

@Injectable()
export class KnowledgeBaseRetrievalService {
  constructor(
    private readonly database: Database,
    private readonly embeddings: EmbeddingProvider,
    private readonly index: VectorIndex,
    private readonly credentials: EmbeddingCredentialService,
    private readonly usage: ProviderUsageService,
    private readonly quotas: ProviderQuotaService,
  ) {}

  async query(orgId: string, input: QueryKnowledgeBase): Promise<RetrievalResult> {
    // The quota is checked FIRST, before the file set is even resolved.
    //
    // Placed after the empty-set early return, an organization over its limit would get an
    // empty result rather than a refusal -- indistinguishable from "your documents are still
    // processing", which sends someone to look at ingestion for a billing problem. Refusing up
    // front is the honest answer, and it is also the cheaper one.
    const providerKey = this.embeddings.billingProviderKey ?? this.embeddings.provider;
    await this.quotas.assertWithinQuota(orgId, providerKey);

    const requested = [...new Set(input.fileIds)];
    const { searchable, unavailable } = await this.resolveFileSet(orgId, requested);

    if (searchable.length === 0) {
      // Not an error: a Knowledge Base whose files are still processing has nothing to say
      // yet, and reporting that as a failure would make a normal state look broken.
      return {
        results: [], scannedChunks: 0, truncated: false,
        unavailableFiles: unavailable, index: this.index.kind,
      };
    }

    // The query is embedded on the SAME account the organization's chunks were, so a
    // customer is not billed for ingestion and Acalys for every search over it.
    const credential = await this.credentials.forProvider(this.embeddings, orgId);
    const embedded = await this.embeddings.embed([input.query], credential);

    // A query is a unit of work in its own right, and it is the one an organization performs
    // most often. Keyed on a fresh id rather than on the file set: two identical searches are
    // two searches, and collapsing them would under-count the thing done most.
    await this.usage.record({
      orgId,
      providerKey,
      unit: embedded.billedTokens !== null ? "tokens" : "requests",
      quantity: embedded.billedTokens ?? 1,
      account: usageAccountOf(credential),
      resourceKind: "kb_query",
      resourceId: newId("providerUsageEvent"),
    });
    const found = await this.index.search({
      orgId,
      fileIds: searchable,
      modelKey: this.embeddings.modelKey,
      dimensions: this.embeddings.dimensions,
      query: normalizeVector(embedded.vectors[0]!),
      topK: input.topK,
      ...(input.minScore !== undefined ? { minScore: input.minScore } : {}),
      ...(input.filters ? { filters: input.filters } : {}),
    });

    return {
      results: found.hits,
      scannedChunks: found.scannedChunks,
      truncated: found.truncated,
      unavailableFiles: unavailable,
      index: this.index.kind,
    };
  }

  /**
   * Splits the requested set into what can actually be searched and what cannot.
   *
   * A file belonging to another organization and one that does not exist produce the SAME
   * reason, so this response cannot be used to prove a foreign id is real.
   */
  private async resolveFileSet(orgId: string, requested: readonly string[]): Promise<{
    searchable: string[];
    unavailable: Array<{ id: string; reason: string }>;
  }> {
    if (requested.length === 0) return { searchable: [], unavailable: [] };
    const rows = await this.database.db
      .select({ id: files.id, status: files.status })
      .from(files)
      .where(and(eq(files.orgId, orgId), inArray(files.id, [...requested]), isNull(files.deletedAt)));

    const byId = new Map(rows.map((row) => [row.id, row.status as string]));
    const searchable: string[] = [];
    const unavailable: Array<{ id: string; reason: string }> = [];
    for (const id of requested) {
      const status = byId.get(id);
      if (status === "ready") searchable.push(id);
      else unavailable.push({ id, reason: status ?? "not_found" });
    }
    return { searchable, unavailable };
  }
}
