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
}).strict();

export type QueryKnowledgeBase = z.infer<typeof QueryKnowledgeBaseSchema>;
