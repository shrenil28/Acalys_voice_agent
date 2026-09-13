import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/common/errors/api-error.js";
import { assertModelPublishable, modelCatalogueIssue } from "../../src/modules/model-catalog/catalogue-conformance.js";
import { modelCatalogFor } from "../../src/modules/model-catalog/model-registry.js";

const listedModel = (provider: string) => {
  const catalog = modelCatalogFor(provider, "model");
  if (catalog?.source !== "reference" || !catalog.models?.values[0]) throw new Error(`${provider} has no listed model`);
  return catalog.models.values[0];
};

describe("model catalogue conformance", () => {
  it.each(["openai", "anthropic", "groq"])("accepts a listed %s model id", (provider) => {
    expect(modelCatalogueIssue({ provider, model: listedModel(provider) })).toBeNull();
  });

  it("accepts the default model", () => {
    expect(modelCatalogueIssue({ provider: "openai", model: "gpt-4o" })).toBeNull();
  });

  it.each([
    // What the dashboard saved before M2A: display names, not ids. OpenAI would 404 on each.
    ["openai", "GPT-5.5"],
    ["openai", "gpt-4o "],
    ["anthropic", "Claude Opus 4.5"],
    ["anthropic", "claude-3-5-sonnet"],
    ["groq", "llama-3.3-70b"],
  ])("refuses an unlisted %s model %j, naming the field", (provider, model) => {
    expect(modelCatalogueIssue({ provider, model })).toEqual({ field: "model.model", provider, model });
  });

  it("compares ids exactly, so a differently cased id is not quietly accepted", () => {
    expect(modelCatalogueIssue({ provider: "openai", model: "GPT-4O" })).not.toBeNull();
  });

  it.each(["custom-llm", "together", "anyscale"])("accepts any model id for %s, whose list accepts unlisted values", (provider) => {
    expect(modelCatalogFor(provider, "model")).toBeDefined();
    expect(modelCatalogueIssue({ provider, model: "my-fine-tuned-model-v7" })).toBeNull();
  });

  it("does not judge a provider whose catalogue has no authoritative list", () => {
    expect(modelCatalogFor("mistral", "model")?.source).toBe("none");
    expect(modelCatalogueIssue({ provider: "mistral", model: "anything" })).toBeNull();
  });

  it("does not judge a provider with no model catalogue at all", () => {
    expect(modelCatalogueIssue({ provider: "not-a-provider", model: "anything" })).toBeNull();
  });

  it("throws a 422 that names the field and where the valid ids are, without listing them", () => {
    const attempt = () => assertModelPublishable({ model: { provider: "openai", model: "GPT-5.5" } });
    expect(attempt).toThrow(ApiError);
    try {
      attempt();
    } catch (error) {
      const apiError = error as ApiError;
      expect(apiError.statusCode).toBe(422);
      expect(apiError.code).toBe("MODEL_NOT_IN_CATALOG");
      expect(apiError.details).toEqual({
        field: "model.model",
        provider: "openai",
        model: "GPT-5.5",
        catalogue: "/dashboard/v1/catalog/models?kind=model&provider=openai",
      });
    }
  });

  it("does not throw for a publishable model", () => {
    expect(() => assertModelPublishable({ model: { provider: "openai", model: "gpt-4o" } })).not.toThrow();
  });
});
