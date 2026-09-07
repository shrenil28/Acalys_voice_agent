import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { recreateTestDatabase } from "../helpers/integration-app.js";

/**
 * Migration 0062 against a POPULATED `files` table.
 *
 * The defect this exists for: 0062 originally added
 * `files_ready_index_evidence_chk` before backfilling the columns it requires, so every
 * existing `ready` row violated it and the migration aborted. No suite caught it, and none
 * structurally could -- they all recreate the schema and meet an empty table, which is the
 * one shape where a constraint on existing data cannot fail.
 *
 * So this test does the opposite: it rewinds the schema to before 0062, seeds the row shapes
 * a real deployment would already hold, and replays the migration's own SQL.
 */
describe.sequential("file index state migration", () => {
  let sql: ReturnType<typeof postgres>;
  let migration: string;
  let orgId: string;

  /** Undo 0062, leaving the table exactly as 0061 left it. */
  const rewind = async () => {
    await sql.unsafe(`
      ALTER TABLE files
        DROP CONSTRAINT IF EXISTS files_ready_index_evidence_chk,
        DROP CONSTRAINT IF EXISTS files_embedded_chunk_count_chk,
        DROP CONSTRAINT IF EXISTS files_embedding_model_key_chk,
        DROP CONSTRAINT IF EXISTS files_target_processing_version_chk,
        DROP CONSTRAINT IF EXISTS files_target_requires_ready_chk,
        DROP COLUMN IF EXISTS embedding_model_key,
        DROP COLUMN IF EXISTS embedded_chunk_count,
        DROP COLUMN IF EXISTS target_processing_version;
      DROP INDEX IF EXISTS files_pending_reindex_idx;
      DROP INDEX IF EXISTS files_searchable_idx;
    `);
  };

  const seedReadyFile = async (suffix: string, withEmbeddings: boolean) => {
    const fileId = `file_mig${suffix}`;
    const text = `Document ${suffix} about refunds and shipping policy.`;
    await sql`
      INSERT INTO files (id, org_id, name, original_filename, storage_provider, storage_key,
                         mime_type, declared_mime_type, size_bytes, checksum_sha256, status,
                         processing_version, parser_id, chunk_count, text_char_count,
                         uploaded_at, ready_at)
      VALUES (${fileId}, ${orgId}, ${`${suffix}.txt`}, ${`${suffix}.txt`}, 'filesystem',
              ${`org/${orgId}/files/${fileId}/${"0".repeat(32)}`}, 'text/plain', 'text/plain',
              ${text.length}, ${"a".repeat(64)}, 'ready', 1, 'text-v1:text', 1, ${text.length},
              clock_timestamp(), clock_timestamp())`;
    await sql`
      INSERT INTO file_chunks (org_id, file_id, processing_version, chunk_index, content,
                               char_count, token_estimate, checksum_sha256, start_offset, end_offset)
      VALUES (${orgId}, ${fileId}, 1, 0, ${text}, ${text.length}, 10, ${"b".repeat(64)}, 0, ${text.length})`;
    if (withEmbeddings) {
      await sql`
        INSERT INTO file_chunk_embeddings (org_id, file_id, processing_version, chunk_index,
                                           model_key, provider, model, dimensions, embedding)
        VALUES (${orgId}, ${fileId}, 1, 0, 'deterministic:acalys-hash-v1:256', 'deterministic',
                'acalys-hash-v1', 256, ${Buffer.alloc(256 * 4)})`;
    }
    return fileId;
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
    migration = await readFile(new URL("../../migrations/0062_file_index_state.sql", import.meta.url), "utf8");
    orgId = `org_mig${Date.now()}`;
    await sql`INSERT INTO organizations (id, name, slug) VALUES (${orgId}, 'Migration Org', ${orgId})`;
  }, 120_000);

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
  });

  it("applies to a table that already holds ready files", async () => {
    await rewind();
    const embedded = await seedReadyFile("embedded", true);
    const legacy = await seedReadyFile("legacy", false);

    // The assertion that matters: replaying the migration against real rows must succeed.
    // Before the backfill was added, this threw 23514 on the very first ready row.
    await expect(sql.unsafe(migration)).resolves.toBeDefined();

    const [withVectors] = await sql`
      SELECT embedding_model_key, embedded_chunk_count, target_processing_version
        FROM files WHERE id = ${embedded}`;
    // Derived from the vectors that actually exist, not invented.
    expect(withVectors!.embedding_model_key).toBe("deterministic:acalys-hash-v1:256");
    expect(withVectors!.embedded_chunk_count).toBe(1);
    expect(withVectors!.target_processing_version).toBeNull();

    const [withoutVectors] = await sql`
      SELECT embedding_model_key, target_processing_version FROM files WHERE id = ${legacy}`;
    // Never searchable, and nothing in a migration can re-embed it -- so it is queued for
    // the background rebuild rather than quietly left claiming to be indexed.
    expect(withoutVectors!.embedding_model_key).toBeNull();
    expect(withoutVectors!.target_processing_version).toBe(2);
  });

  it("still enforces the invariant on rows written after it", async () => {
    // NOT VALID grandfathers existing rows; it does not stop protecting new ones.
    const fresh = `file_mignew${Date.now()}`;
    const rejected = await sql`
      INSERT INTO files (id, org_id, name, original_filename, storage_provider, storage_key,
                         mime_type, declared_mime_type, size_bytes, checksum_sha256, status,
                         processing_version, parser_id, chunk_count, text_char_count,
                         uploaded_at, ready_at)
      VALUES (${fresh}, ${orgId}, 'new.txt', 'new.txt', 'filesystem',
              ${`org/${orgId}/files/${fresh}/${"0".repeat(32)}`}, 'text/plain', 'text/plain',
              10, ${"a".repeat(64)}, 'ready', 1, 'text-v1:text', 5, 10,
              clock_timestamp(), clock_timestamp())`.catch((error: any) => error);

    expect(rejected.code).toBe("23514");
    expect(rejected.constraint_name).toBe("files_ready_index_evidence_chk");
  });
});
