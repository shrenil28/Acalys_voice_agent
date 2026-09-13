import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { Database } from "../../src/common/db/database.js";
import { PgVectorIndex } from "../../src/modules/knowledge-bases/index/pgvector-index.js";
import { ExactVectorIndex } from "../../src/modules/knowledge-bases/index/exact-vector-index.js";
import { DeterministicEmbeddingProvider } from "../../src/modules/knowledge-bases/embeddings/deterministic-embedding-provider.js";
import { encodeEmbedding, normalizeVector } from "../../src/modules/knowledge-bases/embeddings/embedding-provider.js";
import { runMigrations } from "../../src/bin/migrate.js";

/**
 * The pgvector backend, against a database that genuinely has the extension.
 *
 * Run against a dedicated instance rather than the suite's main one, because the extension
 * is exactly what the main one lacks -- and a test that skipped itself when pgvector was
 * absent would have proved nothing while looking green.
 */
const PGVECTOR_URL = process.env.PGVECTOR_TEST_DATABASE_URL
  ?? "postgres://acalys:acalys@127.0.0.1:5544/acalys_pgvec_test";

const DIMENSIONS = 256;
const provider = new DeterministicEmbeddingProvider("acalys-hash-v1", DIMENSIONS);

const DOCUMENTS = [
  "Refunds are issued within thirty days of purchase and returned to the original payment method.",
  "Standard shipping arrives in three to five business days; express is next day before noon.",
  "The espresso machine grinds beans finely and produces a rich crema on every extraction.",
];


/**
 * Fail with the missing dependency named, rather than with a raw driver error.
 *
 * This suite needs a SECOND database that ships the `vector` extension, and when it is not
 * running the driver reports `ECONNREFUSED 127.0.0.1:5544` -- a port number that means nothing
 * to someone who has just cloned the repository, on a suite whose name does not obviously
 * imply a second container. Both failure modes are checked here so the message says what is
 * missing and how to start it:
 *
 *   - the server is not reachable at all;
 *   - the server is reachable but was built from an image without pgvector, which would
 *     otherwise fail later and less clearly inside `ensureSchema()`.
 */
async function assertPgvectorReachable(): Promise<void> {
  const probe = postgres(PGVECTOR_URL, { max: 1, prepare: false, connect_timeout: 5 });
  try {
    const rows = await probe`SELECT 1 AS present FROM pg_available_extensions WHERE name = 'vector'`;
    if (rows.length === 0) {
      throw new Error(
        `The database at ${PGVECTOR_URL} is running but does not offer the \`vector\` extension.\n`
        + "It must be a pgvector-capable image. `npm run test:infra:up` starts the pinned one.",
      );
    }
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ETIMEDOUT" || code === "CONNECT_TIMEOUT") {
      throw new Error(
        `The pgvector test database is not running at ${PGVECTOR_URL}.\n\n`
        + "This suite needs a SECOND PostgreSQL that ships the `vector` extension. The main test\n"
        + "database is deliberately stock postgres, so that the exact-index fallback -- what a\n"
        + "deployment without pgvector actually runs -- keeps being exercised.\n\n"
        + "Start it with:  npm run test:infra:up\n"
        + "Stop it with:   npm run test:infra:down\n\n"
        + `Override the connection with PGVECTOR_TEST_DATABASE_URL if it lives elsewhere. (${code})`,
      );
    }
    throw error;
  } finally {
    await probe.end({ timeout: 2 });
  }
}

describe.sequential("pgvector vector index", () => {
  let sql: ReturnType<typeof postgres>;
  let database: Database;
  let index: PgVectorIndex;
  let orgId: string;
  const fileIds: string[] = [];

  beforeAll(async () => {
    await assertPgvectorReachable();

    // The reset needs its own single-connection client: postgres.js refuses an explicit
    // transaction on a pooled one, and the whole statement must be one transaction so a
    // run killed midway cannot leave the database with no `public` schema at all.
    const reset = postgres(PGVECTOR_URL, { max: 1, prepare: false });
    try {
      await reset.unsafe("BEGIN; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; COMMIT;");
    } finally {
      await reset.end({ timeout: 2 });
    }
    await runMigrations(PGVECTOR_URL);

    sql = postgres(PGVECTOR_URL, { max: 4, prepare: false });

    database = { db: (await import("drizzle-orm/postgres-js")).drizzle(sql) } as unknown as Database;
    index = new PgVectorIndex(database, DIMENSIONS);
    await index.ensureSchema();

    orgId = `org_pgv${Date.now()}`;
    await sql`INSERT INTO organizations (id, name, slug) VALUES (${orgId}, 'PgVector Org', ${orgId})`;

    // Seed three ready files, one chunk each, with real embeddings.
    for (const [ordinal, text] of DOCUMENTS.entries()) {
      const fileId = `file_pgv${ordinal}${Date.now()}`;
      fileIds.push(fileId);
      await sql`
        INSERT INTO files (id, org_id, name, original_filename, storage_provider, storage_key,
                           mime_type, declared_mime_type, size_bytes, checksum_sha256, status,
                           processing_version, parser_id, chunk_count, text_char_count,
                           embedding_model_key, embedded_chunk_count, uploaded_at, ready_at)
        VALUES (${fileId}, ${orgId}, ${`doc-${ordinal}.txt`}, ${`doc-${ordinal}.txt`}, 'filesystem',
                ${`org/${orgId}/files/${fileId}/${"0".repeat(32)}`}, 'text/plain', 'text/plain',
                ${text.length}, ${"a".repeat(64)}, 'ready', 1, 'text-v1:text', 1, ${text.length},
                ${provider.modelKey}, 1, clock_timestamp(), clock_timestamp())`;
      await sql`
        INSERT INTO file_chunks (org_id, file_id, processing_version, chunk_index, content,
                                 char_count, token_estimate, checksum_sha256, start_offset, end_offset)
        VALUES (${orgId}, ${fileId}, 1, 0, ${text}, ${text.length}, 10, ${"b".repeat(64)}, 0, ${text.length})`;

      const { vectors } = await provider.embed([text]);
      await sql`
        INSERT INTO file_chunk_embeddings (org_id, file_id, processing_version, chunk_index,
                                           model_key, provider, model, dimensions, embedding)
        VALUES (${orgId}, ${fileId}, 1, 0, ${provider.modelKey}, 'deterministic', 'acalys-hash-v1',
                ${DIMENSIONS}, ${encodeEmbedding(vectors[0]!)})`;
      await index.synchronize(orgId, fileId, 1, provider.modelKey);
    }
  }, 120_000);

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
  });

  const search = async (backend: PgVectorIndex | ExactVectorIndex, text: string, extra: Record<string, unknown> = {}) => {
    const { vectors } = await provider.embed([text]);
    return backend.search({
      orgId, fileIds, modelKey: provider.modelKey, dimensions: DIMENSIONS,
      query: normalizeVector(vectors[0]!), topK: 3, ...extra,
    } as never);
  };

  it("builds an HNSW index over the stored vectors", async () => {
    const indexes = await sql`
      SELECT indexdef FROM pg_indexes WHERE tablename = 'file_chunk_vectors'`;
    const definitions = indexes.map((row: any) => row.indexdef).join(" ");
    expect(definitions).toContain("hnsw");
    expect(definitions).toContain("vector_cosine_ops");

    const copied = await sql`SELECT count(*)::int AS n FROM file_chunk_vectors`;
    // Every embedding reached the index; a partial copy would silently under-return.
    expect(copied[0]!.n).toBe(DOCUMENTS.length);
  });

  it("ranks the right document first, matching the exact backend", async () => {
    const ann = await search(index, "how long do refunds take");
    const exact = await search(new ExactVectorIndex(database), "how long do refunds take");

    expect(ann.hits.length).toBeGreaterThan(0);
    expect(ann.hits[0]!.fileId).toBe(fileIds[0]);
    // The whole point of an approximate index is that it agrees with the exact answer at
    // this scale; a disagreement on three documents would mean the distances are wrong.
    expect(ann.hits[0]!.fileId).toBe(exact.hits[0]!.fileId);
    expect(ann.hits[0]!.content).toContain("Refunds");
  });

  it("scores cosine similarity in the same direction as the exact backend", async () => {
    const ann = await search(index, "shipping and delivery times");
    const exact = await search(new ExactVectorIndex(database), "shipping and delivery times");
    expect(ann.hits[0]!.fileId).toBe(fileIds[1]);
    // 1 - cosine_distance must land within floating-point noise of the dot product.
    const annScore = ann.hits[0]!.score;
    const exactScore = exact.hits.find((hit) => hit.fileId === fileIds[1])!.score;
    expect(Math.abs(annScore - exactScore)).toBeLessThan(1e-4);
  });

  it("refuses to search another organization's files", async () => {
    const { vectors } = await provider.embed(["refunds"]);
    const leaked = await index.search({
      orgId: "org_someone_else", fileIds, modelKey: provider.modelKey,
      dimensions: DIMENSIONS, query: normalizeVector(vectors[0]!), topK: 3,
    });
    // The org predicate is inside the shared scope both backends use, so the ANN path
    // cannot become the one that forgets it.
    expect(leaked.hits).toEqual([]);
  });

  it("applies allowlisted filters", async () => {
    const byType = await search(index, "refunds", { filters: { mimeTypes: ["application/pdf"] } });
    expect(byType.hits).toEqual([]);

    const capped = await search(index, "refunds", { topK: 3, filters: { maxChunksPerFile: 1 } });
    const perFile = new Map<string, number>();
    for (const hit of capped.hits) perFile.set(hit.fileId, (perFile.get(hit.fileId) ?? 0) + 1);
    expect([...perFile.values()].every((count) => count <= 1)).toBe(true);
  });

  it("drops a file's vectors when it is forgotten", async () => {
    await index.forget(orgId, fileIds[2]!);
    const remaining = await sql`SELECT count(*)::int AS n FROM file_chunk_vectors WHERE file_id = ${fileIds[2]!}`;
    expect(remaining[0]!.n).toBe(0);
    const found = await search(index, "espresso beans crema");
    expect(found.hits.some((hit) => hit.fileId === fileIds[2])).toBe(false);
  });

  it("refuses to start against a column built for a different dimensionality", async () => {
    const mismatched = new PgVectorIndex(database, 512);
    await expect(mismatched.ensureSchema()).rejects.toThrow(/dimensions/i);
  });
});
