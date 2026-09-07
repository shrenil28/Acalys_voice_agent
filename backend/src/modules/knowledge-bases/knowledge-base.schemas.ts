import { z } from "zod";

/**
 * Knowledge Base request shapes.
 *
 * The retrieval identity (provider/model/dimensions) is deliberately NOT accepted here.
 * It is deployment configuration, frozen onto the Knowledge Base at creation by the
 * service: letting a request pick it would let one organization create Knowledge Bases in
 * two vector spaces that look identical in the API and silently cannot be compared.
 */

export const CreateKnowledgeBaseSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).default(""),
  /** Optional initial membership; the same exact-set rules as the replace endpoint. */
  fileIds: z.array(z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/)).max(200).default([]),
}).strict();

export const UpdateKnowledgeBaseSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(1000).optional(),
}).strict().refine((input) => Object.keys(input).length > 0, "Provide a field to update.");

/**
 * Complete-set replacement, not incremental attach/detach.
 *
 * The dashboard edits a Knowledge Base's membership as a list the user sees in full and
 * saves once. Modelling that as a sequence of attach/detach calls would make a partially
 * applied save a reachable state -- some files added, others not, with no transaction
 * boundary around what the user actually pressed save on.
 */
export const ReplaceKnowledgeBaseFilesSchema = z.object({
  fileIds: z.array(z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/)).max(200),
}).strict();

export const KnowledgeBaseListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  search: z.string().trim().max(120).optional(),
}).strict();

export const QueryKnowledgeBaseSchema = z.object({
  query: z.string().trim().min(1).max(4_000),
  topK: z.coerce.number().int().min(1).max(50).default(8),
  /**
   * Cosine similarity floor. Vectors are unit length, so this is in [-1, 1]; omitted means
   * "return the top K whatever they score", which is the right default for a preview.
   */
  minScore: z.coerce.number().min(-1).max(1).optional(),
}).strict();

export type CreateKnowledgeBase = z.infer<typeof CreateKnowledgeBaseSchema>;
export type UpdateKnowledgeBase = z.infer<typeof UpdateKnowledgeBaseSchema>;
export type ReplaceKnowledgeBaseFiles = z.infer<typeof ReplaceKnowledgeBaseFilesSchema>;
export type KnowledgeBaseListQuery = z.infer<typeof KnowledgeBaseListSchema>;
export type QueryKnowledgeBase = z.infer<typeof QueryKnowledgeBaseSchema>;
