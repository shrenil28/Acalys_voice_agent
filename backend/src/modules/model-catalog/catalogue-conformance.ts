import { ApiError } from "../../common/errors/api-error.js";
import { modelCatalogFor } from "./model-registry.js";

/**
 * Whether an Assistant's model may be PUBLISHED, judged against the model catalogue.
 *
 * Model only, in this round. A model id is stored exactly as the provider spells it, so a closed
 * list can be compared directly. Transcriber and voice settings are not judged yet: Acalys still
 * stores some of them in a different shape from the reference lists (a Deepgram voice is saved as
 * the full `aura-2-thalia-en` model id, while the list names the voice `thalia`), and comparing
 * the two now would refuse configurations that are actually valid. They join once M2 normalizes
 * that configuration.
 *
 * Refuses only what is provably wrong:
 * - a provider whose list accepts unlisted values (custom LLM, aggregators) always passes;
 * - a provider with no authoritative list (`source: "none"`) passes, because there is nothing to
 *   judge against, and inventing a list would refuse real models;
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
