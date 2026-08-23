import { z } from "zod";

export const ProviderKindSchema = z.enum(["transcriber", "model", "voice", "phone"]);
export const ProviderCatalogQuerySchema = z.object({ kind: ProviderKindSchema.optional() }).strict();
export type ProviderKind = z.infer<typeof ProviderKindSchema>;
