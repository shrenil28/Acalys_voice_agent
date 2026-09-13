import { PROVIDER_REGISTRY, type ProviderKind } from "../provider-catalog/provider-registry.js";
import { REFERENCE_CATALOG, type ReferenceValueSet } from "./reference-catalog.generated.js";
import { DEEPGRAM_VOICES } from "./deepgram-voices.js";

/**
 * The model catalogue: which models, languages and voices each provider offers, and whether it
 * accepts a value outside its list.
 *
 * Built from two declarations rather than restating either. `PROVIDER_REGISTRY` decides which
 * providers exist in Acalys; `REFERENCE_CATALOG` (generated from the reference platform's
 * published API, never hand-edited) supplies the model and language lists. Voice ids are the one
 * exception, served from provider-owned sources only (see `voiceIdsFor`). This file only records how the two
 * line up, and every place they do not is a named decision with a reason. The tests in
 * `model-catalog.spec.ts` fail when either side changes without this file being updated.
 *
 * Deliberately NOT a database table. `provider_catalog_entries` exists because a database
 * trigger checks credentials against it; nothing in the database consumes model identity, and a
 * projection would need a migration every time a provider ships a model. An operator can still
 * withdraw a whole provider without a deploy through that provider's `enabled` row, which the
 * catalogue endpoint honours.
 */

/** Phone, cloud and observability providers have no models, languages or voices to choose. */
export const CATALOGUED_KINDS = ["model", "transcriber", "voice"] as const satisfies readonly ProviderKind[];
export type CataloguedKind = (typeof CATALOGUED_KINDS)[number];

export function isCataloguedKind(kind: string): kind is CataloguedKind {
  return (CATALOGUED_KINDS as readonly string[]).includes(kind);
}

export type CatalogValueSet = {
  readonly values: readonly string[];
  /**
   * Whether a value outside `values` is accepted: a fine-tuned or aggregator-hosted model, a
   * cloned voice, a regional language code.
   *
   * Taken from the reference platform's schema, not decided here. A closed enum there is a
   * closed list here; an enum alongside a free string, or a bare string, is open.
   */
  readonly acceptsUnlisted: boolean;
};

export type ProviderModelCatalog =
  | {
      readonly providerKey: string;
      readonly kind: CataloguedKind;
      readonly source: "reference";
      /** The reference platform's spelling, which differs from `providerKey` only where aliased below. */
      readonly referenceProvider: string;
      /** `null` means this provider takes no such setting, not that the list is unknown. */
      readonly models: CatalogValueSet | null;
      readonly languages: CatalogValueSet | null;
      readonly voices: CatalogValueSet | null;
    }
  | {
      readonly providerKey: string;
      readonly kind: CataloguedKind;
      /** No reference lists exist for this provider. Nothing is invented in their place. */
      readonly source: "none";
      readonly reason: string;
    };

/**
 * Reference spellings that differ from an existing Acalys provider key.
 *
 * The Acalys key stands in every case: it is already stored in Assistant configuration and in
 * credentials, and migrations are forward-only. `docs/MODEL_LAYER_LEDGER.md` records why each
 * spelling is not adopted.
 */
export const REFERENCE_PROVIDER_ALIASES: Readonly<Record<CataloguedKind, Readonly<Record<string, string>>>> = {
  model: {
    "deep-seek": "deepseek",
    "together-ai": "together",
    "perplexity-ai": "perplexity",
  },
  transcriber: {
    "11labs": "elevenlabs",
    // One `custom` provider per kind instead of three spellings; the kind is the enclosing object.
    "custom-transcriber": "custom",
  },
  voice: {
    "11labs": "elevenlabs",
    "rime-ai": "rime",
    // The reference platform's managed voice is the capability Acalys' managed voice provides.
    vapi: "acalys",
    "custom-voice": "custom",
  },
};

/**
 * Reference providers with no Acalys provider row yet, each naming the round that adds one.
 *
 * Listed rather than silently skipped, so a provider the reference platform adds later fails
 * the placement test until somebody decides where it goes.
 */
export const REFERENCE_PROVIDERS_NOT_YET_CATALOGUED: Readonly<Record<CataloguedKind, Readonly<Record<string, string>>>> = {
  model: {
    vapi: "A managed Acalys model offering is a future catalogue entry under a managed provider, not a copy of another platform's managed model (M1B).",
  },
  transcriber: {
    vapi: "A managed Acalys transcriber is a future catalogue entry under a managed provider, not a copy of another platform's managed transcriber.",
  },
  voice: {},
};

/**
 * Acalys providers the reference platform publishes no lists for, keyed `kind:providerKey`.
 *
 * Each is served with `source: "none"` and this reason, so a client can explain the gap instead
 * of rendering an empty picker that looks like a bug.
 */
export const PROVIDERS_WITHOUT_REFERENCE_LISTS: Readonly<Record<string, string>> = {
  "model:azure-openai":
    "Azure OpenAI is an OpenAI model reached through the customer's own Azure resource, not a separate model list: deployments must be named with OpenAI model ids, and region routing belongs on the OpenAI model (M6).",
  "model:gemini":
    "Superseded key for Google's models; the `google` row carries their lists and holds the Gemini API key. Kept only so historical usage recorded under this key stays resolvable.",
  "model:mistral":
    "The reference platform accepts a Mistral credential but publishes no Mistral model schema, so there is no authoritative model list to serve. Mistral's own list arrives with its adapter (M7a).",
  "transcriber:whisper":
    "Whisper is a model served under an OpenAI key, catalogued as the `openai` transcriber's models. This row remains only because stored Assistant configuration names it, and is superseded in M1B.",
  "voice:vapi":
    "Superseded key for the managed Acalys voice; the `acalys` row carries its lists. Kept only because stored Assistant configuration names it.",
};

const valueSet = (reference: ReferenceValueSet | null): CatalogValueSet | null =>
  reference && { values: reference.values, acceptsUnlisted: reference.openEnded };

/**
 * A provider's voice ids, never taken from the reference platform.
 *
 * Its voice lists are that platform's own preset names (`burt`, `jennifer`), not the provider's
 * voice ids, so serving them would offer customers voices their provider account does not have.
 * Deepgram's come from Deepgram's documented model list; every other provider takes the id from
 * the customer's own voice library, so the list is empty and open. A provider that takes no voice
 * id at all keeps `null`.
 */
function voiceIdsFor(providerKey: string, reference: ReferenceValueSet | null): CatalogValueSet | null {
  if (!reference) return null;
  if (providerKey === "deepgram") {
    // Aura-2 names only: a voice without a `model` uses aura-2, so offering the four names only the
    // first generation has (`stella`, `perseus`, `angus`, `helios`) would offer voices that are then
    // refused at publish. Stored first-generation ids stay valid; `deepgram-voices.ts` judges those.
    return { values: Object.keys(DEEPGRAM_VOICES["aura-2"]), acceptsUnlisted: false };
  }
  return { values: [], acceptsUnlisted: true };
}

function buildCatalog(): readonly ProviderModelCatalog[] {
  const referenceByPair = new Map<string, (typeof REFERENCE_CATALOG)[number]>();
  for (const reference of REFERENCE_CATALOG) {
    if (REFERENCE_PROVIDERS_NOT_YET_CATALOGUED[reference.kind][reference.referenceProvider]) continue;
    const providerKey = REFERENCE_PROVIDER_ALIASES[reference.kind][reference.referenceProvider] ?? reference.referenceProvider;
    referenceByPair.set(`${reference.kind}:${providerKey}`, reference);
  }

  return PROVIDER_REGISTRY.flatMap((entry) =>
    entry.kinds
      .map((served) => served.kind)
      .filter(isCataloguedKind)
      .map((kind): ProviderModelCatalog => {
        const pair = `${kind}:${entry.providerKey}`;
        const reference = referenceByPair.get(pair);
        if (reference) {
          return {
            providerKey: entry.providerKey,
            kind,
            source: "reference",
            referenceProvider: reference.referenceProvider,
            models: valueSet(reference.models),
            languages: valueSet(reference.languages),
            voices: voiceIdsFor(entry.providerKey, reference.voiceIds),
          };
        }
        // An empty reason is never valid; the unit suite fails on it. Not thrown here, because a
        // registry edit that forgot this file should fail a test, not stop the API booting.
        return { providerKey: entry.providerKey, kind, source: "none", reason: PROVIDERS_WITHOUT_REFERENCE_LISTS[pair] ?? "" };
      }),
  );
}

export const MODEL_CATALOG: readonly ProviderModelCatalog[] = buildCatalog();

const BY_PAIR: ReadonlyMap<string, ProviderModelCatalog> = new Map(
  MODEL_CATALOG.map((catalog) => [`${catalog.kind}:${catalog.providerKey}`, catalog]),
);

export function modelCatalogFor(providerKey: string, kind: CataloguedKind): ProviderModelCatalog | undefined {
  return BY_PAIR.get(`${kind}:${providerKey}`);
}
