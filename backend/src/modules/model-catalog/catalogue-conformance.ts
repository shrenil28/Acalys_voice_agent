import { ApiError } from "../../common/errors/api-error.js";
import { modelCatalogFor } from "./model-registry.js";

/**
 * Whether an Assistant's model and transcriber may be PUBLISHED, judged against the model catalogue.
 *
 * Judged here: the model id (M2A), and the transcriber's model and language (M2C). Each is stored
 * the way the provider spells it, so a closed list can be compared directly.
 *
 * NOT judged yet: voice settings. Acalys still stores some voices in a different shape from the
 * reference lists (a Deepgram voice is saved as the full `aura-2-thalia-en` model id, while the list
 * names the voice `thalia`), and comparing the two now would refuse configurations that are
 * actually valid. Voices join once M2 normalizes that configuration.
 *
 * Refuses only what is provably wrong:
 * - a list that accepts unlisted values (custom LLM, aggregators, Deepgram's custom-trained models)
 *   always passes;
 * - a provider with no authoritative list (`source: "none"`) passes, because there is nothing to
 *   judge against, and inventing a list would refuse real configurations;
 * - a setting the provider does not take (a `null` list) is not judged;
 * - a provider with no catalogue at all passes here, because the Assistant schema already decides
 *   which providers exist.
 *
 * NOT applied at admission. An already-published version keeps running (decision 1 in
 * `docs/MODEL_LAYER_LEDGER.md`); this gate stops a NEW publish from minting one.
 */

export type ModelCatalogueIssue = {
  readonly field: "model.model";
  readonly provider: string;
  readonly model: string;
};

export function modelCatalogueIssue(model: { readonly provider: string; readonly model: string }): ModelCatalogueIssue | null {
  const catalog = modelCatalogFor(model.provider, "model");
  if (!catalog || catalog.source !== "reference" || !catalog.models || catalog.models.acceptsUnlisted) return null;
  if (catalog.models.values.includes(model.model)) return null;
  return { field: "model.model", provider: model.provider, model: model.model };
}

export function assertModelPublishable(snapshot: { readonly model: { readonly provider: string; readonly model: string } }): void {
  const issue = modelCatalogueIssue(snapshot.model);
  if (!issue) return;
  throw new ApiError(
    422,
    "MODEL_NOT_IN_CATALOG",
    "The Assistant's model is not one this provider offers. Choose a model id from the model catalogue before publishing.",
    {
      ...issue,
      // Where the valid ids are, rather than the ids themselves: OpenAI alone lists over a
      // hundred, and an error body is the wrong place to ship a catalogue.
      catalogue: `/dashboard/v1/catalog/models?kind=model&provider=${encodeURIComponent(issue.provider)}`,
    },
  );
}

export type TranscriberCatalogueIssue = {
  readonly field: "transcriber.model" | "transcriber.language";
  readonly provider: string;
  readonly value: string;
};

export function transcriberCatalogueIssues(transcriber: {
  readonly provider: string;
  readonly model: string;
  readonly language: string;
}): TranscriberCatalogueIssue[] {
  const catalog = modelCatalogFor(transcriber.provider, "transcriber");
  if (!catalog || catalog.source !== "reference") return [];
  const issues: TranscriberCatalogueIssue[] = [];
  const judge = (
    field: TranscriberCatalogueIssue["field"],
    list: { readonly values: readonly string[]; readonly acceptsUnlisted: boolean } | null,
    value: string,
  ) => {
    if (!list || list.acceptsUnlisted || list.values.includes(value)) return;
    issues.push({ field, provider: transcriber.provider, value });
  };
  judge("transcriber.model", catalog.models, transcriber.model);
  judge("transcriber.language", catalog.languages, transcriber.language);
  return issues;
}

export function assertTranscriberPublishable(snapshot: {
  readonly transcriber: { readonly provider: string; readonly model: string; readonly language: string };
}): void {
  const issues = transcriberCatalogueIssues(snapshot.transcriber);
  if (issues.length === 0) return;
  throw new ApiError(
    422,
    "TRANSCRIBER_NOT_IN_CATALOG",
    "The Assistant's transcriber uses a model or language this provider does not offer. Choose values from the model catalogue before publishing.",
    {
      issues,
      catalogue: `/dashboard/v1/catalog/models?kind=transcriber&provider=${encodeURIComponent(snapshot.transcriber.provider)}`,
    },
  );
}
