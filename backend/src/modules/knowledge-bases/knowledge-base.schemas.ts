import { z } from "zod";

/**
 * A Knowledge Base is a NAMED SET OF FILES declared inside a Query Tool, matching the
 * shape the Tools editor already presents and Vapi's Knowledge Base V2 semantics:
 *
 *     File --> Knowledge Base (Query Tool config) --> Assistant (via its Tool binding)
 *
 * There is deliberately no Knowledge Base *resource*. An earlier revision of this slice
 * created one -- its own table, its own page, its own nav item -- beside a Query Tool
 * editor that already had Name, Description, Model and Files fields for exactly this. That
 * was a second concept for something the product already had, so it was removed.
 *
 * What IS durable is the File, its chunks and its embeddings. A Knowledge Base is a view
 * over them, and this schema describes the only request that reads one.
 */

const FileIdSchema = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/);

export const QueryKnowledgeBaseSchema = z.object({
  /**
   * The Knowledge Base: the files to search. Every id is checked against the caller's
   * organization, and retrieval joins on `org_id` regardless, so an id from elsewhere
   * matches nothing rather than leaking a chunk.
   */
  fileIds: z.array(FileIdSchema).min(1).max(200),
  query: z.string().trim().min(1).max(4_000),
  topK: z.coerce.number().int().min(1).max(50).default(8),
  /** Cosine floor. Vectors are unit length, so this is in [-1, 1]. */
  minScore: z.coerce.number().min(-1).max(1).optional(),
  /**
   * Allowlisted narrowing. Every field maps to a parameterized comparison against a
   * column; there is deliberately no free-form filter expression, which on a path that
   * runs per Assistant turn would be an injection surface and an unbounded-query surface
   * at once.
   */
  filters: z.object({
    mimeTypes: z.array(z.enum([
      "application/pdf", "text/plain", "text/markdown", "text/csv", "application/json",
    ])).min(1).max(5).optional(),
    /**
     * ISO-8601 instants, not `z.coerce.date()`.
     *
     * A coerced date has no JSON Schema representation, so the published contract could not
     * describe it -- and a filter the OpenAPI document cannot express is one no generated
     * client can send. The string is the wire type; the Date is an implementation detail.
     */
    createdAfter: z.iso.datetime({ offset: true }).transform((value) => new Date(value)).optional(),
    createdBefore: z.iso.datetime({ offset: true }).transform((value) => new Date(value)).optional(),
    /**
     * Stops one long document crowding out every other source. Eight chunks from one page
     * answer worse than eight chunks from eight places.
     */
    maxChunksPerFile: z.coerce.number().int().min(1).max(50).optional(),
  }).strict().optional(),
}).strict().refine(
  (input) => !input.filters?.createdAfter || !input.filters?.createdBefore
    || input.filters.createdAfter <= input.filters.createdBefore,
  { message: "createdAfter must not be later than createdBefore.", path: ["filters"] },
);

export type QueryKnowledgeBase = z.infer<typeof QueryKnowledgeBaseSchema>;
