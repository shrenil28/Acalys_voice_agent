import { api } from "@/lib/api/client";

/**
 * The model catalogue: which models, languages and voices each provider offers.
 *
 * Code-owned on the server and identical for every organization. The dashboard reads it instead
 * of carrying its own lists, because a list the dashboard invents is a list the server will refuse
 * at publish.
 */

export type ModelCatalogKind = "model" | "transcriber" | "voice";
export type ProviderCatalogKind =
  | ModelCatalogKind
  | "phone"
  | "cloud"
  | "observability";

export type PhoneNumberRegistrationUnavailableReason =
  | "managed_number_adapter_unavailable"
  | "sip_uri_adapter_unavailable"
  | "carrier_adapter_not_certified"
  | "sip_trunk_adapter_unavailable"
  | "provider_not_registered";

export type PhoneNumberProviderCapabilities = {
  registration:
    | { available: true; reasonCode: null }
    | { available: false; reasonCode: PhoneNumberRegistrationUnavailableReason };
  inboundVoice: boolean;
  outboundVoice: boolean;
  sms: boolean;
};

export type ProviderCatalogEntry = {
  id: string;
  kind: ProviderCatalogKind;
  key: string;
  name: string;
  capabilities: Record<string, unknown>;
  acceptsCredential: boolean;
  credentialFields: Array<{
    name: string;
    label: string;
    secret: boolean;
    required: boolean;
    maxLength: number;
  }>;
  executable: boolean;
  selectable: boolean;
  /** Non-null only for kind=phone. Unknown/missing capability data must fail closed. */
  phoneNumberCapabilities: PhoneNumberProviderCapabilities | null;
};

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

export async function fetchProviderCatalog(
  filter: { kind?: ProviderCatalogKind } = {},
  signal?: AbortSignal,
): Promise<ProviderCatalogEntry[]> {
  const params = new URLSearchParams();
  if (filter.kind) params.set("kind", filter.kind);
  const query = params.toString();
  return api.get<ProviderCatalogEntry[]>(
    `/catalog/providers${query ? `?${query}` : ""}`,
    signal ? { signal } : {},
  );
}
