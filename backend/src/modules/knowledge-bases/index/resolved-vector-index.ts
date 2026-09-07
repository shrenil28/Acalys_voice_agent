import { Injectable, Logger } from "@nestjs/common";
import { Database } from "../../../common/db/database.js";
import { env } from "../../../config/env.js";
import { ExactVectorIndex } from "./exact-vector-index.js";
import { PgVectorIndex } from "./pgvector-index.js";
import { VectorIndex, type VectorSearchRequest, type VectorSearchResult } from "./vector-index.js";

/**
 * Picks the search backend on first use, not at container build.
 *
 * Choosing it means asking the database which extensions it has, and a provider factory runs
 * during instantiation -- before `Database`'s own lifecycle hook has connected the pool.
 * Doing the query there did not fail cleanly; it hung forever, and Nest's `abortOnError`
 * turned that into a worker dying with no message at all. Deferring it also means a database
 * blip at startup can no longer stop the API from booting: the first query pays for the
 * detection and every later one reuses it.
 *
 * The resolution is memoized as a promise, so concurrent first queries share one probe
 * rather than racing to run the schema DDL.
 */
@Injectable()
export class ResolvedVectorIndex extends VectorIndex {
  private readonly logger = new Logger(ResolvedVectorIndex.name);
  private resolution: Promise<VectorIndex> | null = null;
  private resolved: VectorIndex | null = null;

  constructor(private readonly database: Database) {
    super();
  }

  /**
   * Before resolution this reports the configured intent. Diagnostics must never be the
   * thing that triggers a database probe.
   */
  get kind(): "exact" | "pgvector" {
    return this.resolved?.kind ?? (env().VECTOR_INDEX === "pgvector" ? "pgvector" : "exact");
  }

  get approximate(): boolean {
    return this.resolved?.approximate ?? false;
  }

  async search(request: VectorSearchRequest): Promise<VectorSearchResult> {
    return (await this.backend()).search(request);
  }

  async synchronize(orgId: string, fileId: string, processingVersion: number, modelKey: string): Promise<void> {
    return (await this.backend()).synchronize(orgId, fileId, processingVersion, modelKey);
  }

  async forget(orgId: string, fileId: string): Promise<void> {
    return (await this.backend()).forget(orgId, fileId);
  }

  private backend(): Promise<VectorIndex> {
    this.resolution ??= this.choose()
      .then((index) => {
        this.resolved = index;
        this.logger.log({
          event: "vector_index_selected",
          component: "vector_index",
          kind: index.kind,
          approximate: index.approximate,
        });
        return index;
      })
      .catch((error: unknown) => {
        // A failed probe must not be memoized as a permanent decision: a transient
        // connection error is not an answer, and the extension may appear on a later deploy.
        this.resolution = null;
        throw error;
      });
    return this.resolution;
  }

  private async choose(): Promise<VectorIndex> {
    const config = env();
    if (config.VECTOR_INDEX === "exact") return new ExactVectorIndex(this.database);

    const available = await PgVectorIndex.isAvailable(this.database);
    if (!available) {
      if (config.VECTOR_INDEX === "pgvector") {
        // Explicitly requested and genuinely absent: fail loudly rather than quietly serving
        // linear scans to a deployment that budgeted for an index.
        throw new Error(
          "VECTOR_INDEX=pgvector was requested but the `vector` extension is not available in "
          + "this database. Use a pgvector-enabled image, or set VECTOR_INDEX=exact.",
        );
      }
      return new ExactVectorIndex(this.database);
    }

    const index = new PgVectorIndex(this.database, config.EMBEDDING_DIMENSIONS);
    await index.ensureSchema();
    return index;
  }
}
