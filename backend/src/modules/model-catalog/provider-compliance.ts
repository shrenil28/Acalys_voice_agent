import { ApiError } from "../../common/errors/api-error.js";
import { providerEntry } from "../provider-catalog/provider-registry.js";
import { CATALOGUED_KINDS, REFERENCE_PROVIDER_ALIASES, type CataloguedKind } from "./model-registry.js";

/**
 * Which providers an organization in HIPAA compliance mode may select.
 *
 * Organization-wide, with no per-Assistant exception, matching the reference platform: with the
 * mode on, "Vapi rejects configuration changes that select a non-compliant provider", and only
 * the listed model, voice and transcriber providers may be chosen.
 *
 * ## This is enforcement of a provider allowlist, not a compliance claim
 *
 * Refusing a provider that has not signed a BAA is one necessary control. It does not make a
 * deployment compliant, and nothing here says otherwise.
 *
 * ## Where it is applied, and why each layer exists
 *
 * - SAVE: a write that selects a non-compliant provider is refused, as on the reference platform.
 *   Only a write that SETS a provider is judged, so an Assistant created before the mode was
 *   switched on stays editable.
 * - PUBLISH: a new version carrying a non-compliant provider is refused.
 * - ADMISSION: the load-bearing layer. Every snapshot a Call can run -- the target and every
 *   member of every Squad it can reach, saved or transient -- is judged, so no older
 *   configuration and no path that skipped the first two layers can send call audio to a
 *   provider outside the list.
 */

export type ComplianceMode = "off" | "hipaa";

/** The reference platform's HIPAA provider list, in its own spellings, retrieved 13 September 2026. */
export const HIPAA_REFERENCE_PROVIDERS: Readonly<Record<CataloguedKind, readonly string[]>> = {
  model: ["anthropic", "anthropic-bedrock", "anthropic-vertex", "azure-openai", "baseten", "custom-llm", "google", "openai", "together-ai", "xai"],
  voice: ["azure", "cartesia", "deepgram", "11labs", "rime-ai", "vapi", "xai"],
  transcriber: ["azure", "cartesia", "deepgram", "soniox", "xai"],
};

export const HIPAA_REFERENCE_SOURCE = "https://docs.vapi.ai/security-and-privacy/hipaa";

/**
 * Listed providers with no Acalys provider row, so they cannot be selected at all. Recorded rather
 * than skipped, so the list is visibly complete. Adding the provider means adding its registry row;
 * the eligibility then follows with no edit here.
 */
export const HIPAA_REFERENCE_PROVIDERS_NOT_CATALOGUED: Readonly<Record<string, string>> = {
  "model:anthropic-vertex": "Anthropic models through Google Vertex AI have no Acalys provider row yet, so no Assistant can select them.",
  "model:baseten": "Baseten has no Acalys provider row yet, so no Assistant can select it.",
};

const referenceToAcalys = (kind: CataloguedKind, referenceProvider: string): string =>
  // The documentation spells ElevenLabs `11labs` for voices too; the transcriber alias covers it.
  REFERENCE_PROVIDER_ALIASES[kind][referenceProvider] ?? REFERENCE_PROVIDER_ALIASES.transcriber[referenceProvider] ?? referenceProvider;

/** The Acalys provider keys eligible in HIPAA mode, derived from the reference list. */
function eligibleFor(kind: CataloguedKind): ReadonlySet<string> {
  return new Set(
    HIPAA_REFERENCE_PROVIDERS[kind]
      .filter((referenceProvider) => !HIPAA_REFERENCE_PROVIDERS_NOT_CATALOGUED[`${kind}:${referenceProvider}`])
      .map((referenceProvider) => referenceToAcalys(kind, referenceProvider))
      .filter((providerKey) => providerEntry(providerKey)?.kinds.some((served) => served.kind === kind)),
  );
}

/** The Acalys provider keys eligible in HIPAA mode, derived from the reference list. */
export const HIPAA_ELIGIBLE_PROVIDERS: Readonly<Record<CataloguedKind, ReadonlySet<string>>> = {
  model: eligibleFor("model"),
  transcriber: eligibleFor("transcriber"),
  voice: eligibleFor("voice"),
};

export type ProviderComplianceIssue = {
  /** The configuration path that selects the provider, e.g. `voice.fallbackPlan.voices[1].provider`. */
  readonly field: string;
  readonly kind: CataloguedKind;
  readonly provider: string;
  /** The Squad member whose configuration it is, when judged at Squad or Call admission. */
  readonly member?: string;
};

/**
 * The provider selections to judge. A section, or a provider inside it, that is absent is not
 * judged -- which is how a save judges only what the write actually selects.
 */
export type ProviderSelections = {
  readonly transcriber?: { readonly provider?: unknown } | null;
  readonly model?: { readonly provider?: unknown } | null;
  readonly voice?: {
    readonly provider?: unknown;
    readonly fallbackPlan?: { readonly voices?: ReadonlyArray<{ readonly provider?: unknown }> } | null;
  } | null;
};

export function providerComplianceIssues(
  mode: ComplianceMode,
  selections: ProviderSelections,
  member?: string,
  /** Prepended to each field, naming the layer the selection came from (e.g. `assistantOverrides`). */
  prefix?: string,
): ProviderComplianceIssue[] {
  if (mode === "off") return [];
  const issues: ProviderComplianceIssue[] = [];
  const judge = (kind: CataloguedKind, path: string, provider: unknown) => {
    // A non-string is a shape problem the schema reports; this only judges named providers.
    if (typeof provider !== "string") return;
    if (HIPAA_ELIGIBLE_PROVIDERS[kind].has(provider)) return;
    const field = prefix ? `${prefix}.${path}` : path;
    issues.push({ field, kind, provider, ...(member === undefined ? {} : { member }) });
  };
  judge("transcriber", "transcriber.provider", selections.transcriber?.provider);
  judge("model", "model.provider", selections.model?.provider);
  judge("voice", "voice.provider", selections.voice?.provider);
  (selections.voice?.fallbackPlan?.voices ?? []).forEach((fallback, index) =>
    judge("voice", `voice.fallbackPlan.voices[${index}].provider`, fallback?.provider));
  return issues;
}

/**
 * One override document and where it came from.
 *
 * An override is shallow-merged into `transcriber`, `model` and `voice` by the effective-member
 * resolver, so any provider named in it could replace the snapshot's provider once that override
 * is applied. Admission therefore judges every layer, not only the snapshot underneath it: a
 * HIPAA-eligible primary with a non-eligible override would otherwise pass the gate and be
 * replaced afterwards.
 */
export type OverrideLayer = {
  /** The layer's name, used as the field prefix, e.g. `assistantOverrides` or `squad.overrides`. */
  readonly path: string;
  readonly document: unknown;
  readonly member?: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function overrideLayerComplianceIssues(
  mode: ComplianceMode,
  layers: readonly OverrideLayer[],
): ProviderComplianceIssue[] {
  if (mode === "off") return [];
  return layers.flatMap((layer) =>
    isPlainObject(layer.document)
      ? providerComplianceIssues(mode, layer.document as ProviderSelections, layer.member, layer.path)
      : []);
}

/**
 * Every override a member's handoff destinations carry.
 *
 * A destination's `assistantOverrides` and `squadOverrides` are layered onto whoever the handoff
 * reaches, so they select providers exactly as a member override does. Walked defensively: this is
 * stored JSON, and a malformed entry must not throw past the compliance decision.
 */
export function handoffOverrideLayers(handoffTools: unknown, member?: string): OverrideLayer[] {
  if (!Array.isArray(handoffTools)) return [];
  const layers: OverrideLayer[] = [];
  handoffTools.forEach((tool, toolIndex) => {
    if (!isPlainObject(tool) || !Array.isArray(tool.destinations)) return;
    tool.destinations.forEach((destination, destinationIndex) => {
      if (!isPlainObject(destination)) return;
      for (const key of ["assistantOverrides", "squadOverrides"] as const) {
        if (destination[key] === undefined) continue;
        layers.push({
          path: `handoffTools[${toolIndex}].destinations[${destinationIndex}].${key}`,
          document: destination[key],
          ...(member === undefined ? {} : { member }),
        });
      }
    });
  });
  return layers;
}

/**
 * The provider selections a WRITE makes, given the write and the configuration it produces.
 *
 * A provider is selected only when the write sets it: changing a voice's speed does not select a
 * voice provider, so an Assistant created before HIPAA mode was switched on stays editable. Writing
 * a fallback plan selects every voice in it. The merged value is judged, not the raw input, so the
 * provider judged is exactly the one that would be stored.
 */
export function providerSelectionsWrittenBy(
  input: {
    readonly transcriber?: { readonly provider?: unknown } | undefined;
    readonly model?: { readonly provider?: unknown } | undefined;
    readonly voice?: { readonly provider?: unknown; readonly fallbackPlan?: unknown } | undefined;
  },
  next: ProviderSelections,
): ProviderSelections {
  const voiceProvider = input.voice?.provider !== undefined;
  const voiceFallbacks = input.voice?.fallbackPlan !== undefined;
  return {
    ...(input.transcriber?.provider !== undefined ? { transcriber: next.transcriber } : {}),
    ...(input.model?.provider !== undefined ? { model: next.model } : {}),
    ...(voiceProvider || voiceFallbacks
      ? {
          voice: {
            ...(voiceProvider ? { provider: next.voice?.provider } : {}),
            ...(voiceFallbacks ? { fallbackPlan: next.voice?.fallbackPlan ?? null } : {}),
          },
        }
      : {}),
  };
}

export function assertProviderCompliance(mode: ComplianceMode, issues: readonly ProviderComplianceIssue[]): void {
  if (issues.length === 0) return;
  throw new ApiError(
    422,
    "PROVIDER_NOT_COMPLIANT",
    "This organization is in HIPAA compliance mode, which permits only HIPAA-eligible model, transcriber and voice providers. Choose an eligible provider for each listed field.",
    // Provider keys, configuration paths and member names only: this can reach a Call failure
    // reason, so it carries no prompt text and nothing else drawn from customer content.
    { mode, issues },
  );
}
