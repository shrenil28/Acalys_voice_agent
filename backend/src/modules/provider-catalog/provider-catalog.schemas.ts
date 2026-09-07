import { z } from "zod";
import { PROVIDER_KINDS } from "./provider-registry.js";

/**
 * Derived from the registry rather than restated, so a kind can never be servable by the
 * catalogue table and unfilterable through its own API -- which is what happened when `cloud`
 * and `observability` were added to the schema and this enum was not.
 */
export const ProviderKindSchema = z.enum(PROVIDER_KINDS);
export const ProviderCatalogQuerySchema = z.object({ kind: ProviderKindSchema.optional() }).strict();
export type ProviderKind = z.infer<typeof ProviderKindSchema>;
