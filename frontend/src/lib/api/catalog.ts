import { api } from "@/lib/api/client";

/**
 * The model catalogue: which models, languages and voices each provider offers.
 *
 * Code-owned on the server and identical for every organization. The dashboard reads it instead
 * of carrying its own lists, because a list the dashboard invents is a list the server will refuse
 * at publish.
 */

export type ModelCatalogKind = "model" | "transcriber" | "voice";

export type ModelCatalogValueSet = {
  values: string[];
  /** Whether a value outside `values` is accepted, such as a fine-tuned model or a cloned voice. */
  acceptsUnlisted: boolean;
};

export type ModelCatalogEntry = {
  provider: string;
  kind: ModelCatalogKind;
  /** `none` when no authoritative lists exist for this provider; `reason` then says why. */
  source: "reference" | "none";
  reason: string | null;
  /** Whether this deployment can run a Call using this provider. */
  executable: boolean;
  /** Whether an Assistant may select this provider at all. */
  selectable: boolean;
  models: ModelCatalogValueSet | null;
  languages: ModelCatalogValueSet | null;
  voices: ModelCatalogValueSet | null;
};

export async function fetchModelCatalog(
  filter: { kind?: ModelCatalogKind; provider?: string } = {},
  signal?: AbortSignal,
): Promise<ModelCatalogEntry[]> {
  const params = new URLSearchParams();
  if (filter.kind) params.set("kind", filter.kind);
  if (filter.provider) params.set("provider", filter.provider);
  const query = params.toString();
  return api.get<ModelCatalogEntry[]>(`/catalog/models${query ? `?${query}` : ""}`, signal ? { signal } : {});
}
