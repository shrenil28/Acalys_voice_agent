import { z } from "zod";
import { CATALOGUED_KINDS } from "./model-registry.js";

/**
 * Strict, so a misspelt filter (`?providers=openai`) is a 422 rather than an unfiltered
 * catalogue that looks like the filter matched everything.
 */
export const ModelCatalogQuerySchema = z.object({
  kind: z.enum(CATALOGUED_KINDS).optional(),
  provider: z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9-]*$/).optional(),
}).strict();
