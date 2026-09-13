import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/common/errors/api-error.js";
import {
  assertModelParametersPublishable,
  assertModelPublishable,
  assertTranscriberPublishable,
  assertVoicePublishable,
  modelCatalogueIssue,
  modelParameterIssues,
  transcriberCatalogueIssues,
  voiceCatalogueIssues,
} from "../../src/modules/model-catalog/catalogue-conformance.js";
import { modelCatalogFor } from "../../src/modules/model-catalog/model-registry.js";

const listedModel = (provider: string) => {
  const catalog = modelCatalogFor(provider, "model");
  if (catalog?.source !== "reference" || !catalog.models?.values[0]) throw new Error(`${provider} has no listed model`);
  return catalog.models.values[0];
};

/** A listed transcriber model and language, read from the catalogue rather than assumed. */
const listedTranscriber = (provider: string) => {
  const catalog = modelCatalogFor(provider, "transcriber");
  if (catalog?.source !== "reference" || !catalog.models?.values[0] || !catalog.languages?.values[0]) {
    throw new Error(`${provider} has no listed transcriber model and language`);
  }
  return { provider, model: catalog.models.values[0], language: catalog.languages.values[0] };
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

describe("transcriber catalogue conformance", () => {
  it("accepts any model and language for Deepgram, whose lists accept unlisted values", () => {
    // Deepgram accepts custom-trained model ids and regional language codes beyond its list.
    expect(transcriberCatalogueIssues({ provider: "deepgram", model: "nova-3", language: "en-US" })).toEqual([]);
    expect(transcriberCatalogueIssues({ provider: "deepgram", model: "acme-custom-trained-v2", language: "en-ZA" })).toEqual([]);
  });

  it.each(["assembly-ai", "gladia", "speechmatics"])("accepts a listed %s model and language", (provider) => {
    expect(transcriberCatalogueIssues(listedTranscriber(provider))).toEqual([]);
  });

  it("refuses an unlisted model and an unlisted language on a closed list, naming each field", () => {
    const listed = listedTranscriber("gladia");
    expect(transcriberCatalogueIssues({ provider: "gladia", model: "Solaria 1", language: "Klingon" })).toEqual([
      { field: "transcriber.model", provider: "gladia", value: "Solaria 1" },
      { field: "transcriber.language", provider: "gladia", value: "Klingon" },
    ]);
    // Each field is judged on its own, so a valid model with a bad language names only the language.
    expect(transcriberCatalogueIssues({ provider: "gladia", model: listed.model, language: "Klingon" })).toEqual([
      { field: "transcriber.language", provider: "gladia", value: "Klingon" },
    ]);
  });

  it("does not judge a provider with no authoritative lists", () => {
    expect(modelCatalogFor("whisper", "transcriber")?.source).toBe("none");
    expect(transcriberCatalogueIssues({ provider: "whisper", model: "anything", language: "anything" })).toEqual([]);
  });

  it("throws a 422 carrying every issue and the catalogue location", () => {
    try {
      assertTranscriberPublishable({ transcriber: { provider: "gladia", model: "Solaria 1", language: listedTranscriber("gladia").language } });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const apiError = error as ApiError;
      expect(apiError.statusCode).toBe(422);
      expect(apiError.code).toBe("TRANSCRIBER_NOT_IN_CATALOG");
      expect(apiError.details).toEqual({
        issues: [{ field: "transcriber.model", provider: "gladia", value: "Solaria 1" }],
        catalogue: "/dashboard/v1/catalog/models?kind=transcriber&provider=gladia",
      });
    }
  });

  it("does not throw for a publishable transcriber", () => {
    expect(() => assertTranscriberPublishable({ transcriber: { provider: "deepgram", model: "nova-3", language: "en-US" } })).not.toThrow();
  });
});

describe("model parameter ranges", () => {
  it("accepts the default model settings and the edges of each range", () => {
    expect(modelParameterIssues({ provider: "openai", temperature: 0.7 })).toEqual([]);
    expect(modelParameterIssues({ provider: "openai", temperature: 0, maxTokens: 50 })).toEqual([]);
    expect(modelParameterIssues({ provider: "openai", temperature: 2, maxTokens: 10_000 })).toEqual([]);
    expect(modelParameterIssues({ provider: "anthropic", temperature: 1, maxTokens: 500 })).toEqual([]);
  });

  it.each([
    ["openai", -0.01],
    ["openai", 2.01],
    ["groq", 2.5],
  ])("refuses a %s temperature of %d, naming the range", (provider, temperature) => {
    expect(modelParameterIssues({ provider, temperature })).toEqual([
      { field: "model.temperature", provider, value: temperature, minimum: 0, maximum: 2 },
    ]);
  });

  it("holds Anthropic to its own 0-1 temperature range, not the wider one", () => {
    // Anthropic's API rejects anything above 1.0; the wider range would pass it through to the Call.
    expect(modelParameterIssues({ provider: "anthropic", temperature: 1.2 })).toEqual([
      { field: "model.temperature", provider: "anthropic", value: 1.2, minimum: 0, maximum: 1 },
    ]);
  });

  it.each([49, 10_001, 1, 1_000_000])("refuses maxTokens of %d", (maxTokens) => {
    expect(modelParameterIssues({ provider: "openai", temperature: 0.7, maxTokens })).toEqual([
      { field: "model.maxTokens", provider: "openai", value: maxTokens, minimum: 50, maximum: 10_000 },
    ]);
  });

  it("reports every out-of-range setting at once", () => {
    expect(modelParameterIssues({ provider: "anthropic", temperature: 1.5, maxTokens: 20 }).map((issue) => issue.field))
      .toEqual(["model.temperature", "model.maxTokens"]);
  });

  it("throws a 422 carrying every issue", () => {
    try {
      assertModelParametersPublishable({ model: { provider: "anthropic", temperature: 1.5 } });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const apiError = error as ApiError;
      expect(apiError.statusCode).toBe(422);
      expect(apiError.code).toBe("MODEL_PARAMETER_OUT_OF_RANGE");
      expect(apiError.details).toEqual({
        issues: [{ field: "model.temperature", provider: "anthropic", value: 1.5, minimum: 0, maximum: 1 }],
      });
    }
  });
});

describe("voice catalogue conformance", () => {
  it("accepts the default managed voice, which names no model", () => {
    expect(voiceCatalogueIssues({ provider: "acalys", voiceId: "elliot-acalys-001" })).toEqual([]);
  });

  it("accepts a Deepgram voice as a bare name, with or without a generation, and a stored combined id", () => {
    expect(voiceCatalogueIssues({ provider: "deepgram", voiceId: "thalia" })).toEqual([]);
    expect(voiceCatalogueIssues({ provider: "deepgram", voiceId: "celeste", model: "aura-2" })).toEqual([]);
    expect(voiceCatalogueIssues({ provider: "deepgram", voiceId: "aura-2-thalia-en" })).toEqual([]);
  });

  it("refuses a Deepgram voice Deepgram does not offer, naming the field at fault", () => {
    expect(voiceCatalogueIssues({ provider: "deepgram", voiceId: "clara" })).toEqual([
      { field: "voice.voiceId", provider: "deepgram", value: "clara" },
    ]);
    // A real name on a generation that lacks it: the voice is at fault, not the model.
    expect(voiceCatalogueIssues({ provider: "deepgram", voiceId: "thalia", model: "aura" })).toEqual([
      { field: "voice.voiceId", provider: "deepgram", value: "thalia" },
    ]);
    expect(voiceCatalogueIssues({ provider: "deepgram", voiceId: "thalia", model: "aura-3" })).toEqual([
      { field: "voice.model", provider: "deepgram", value: "aura-3" },
    ]);
  });

  it("judges a voice model against the provider's list, and never its voice id", () => {
    expect(voiceCatalogueIssues({ provider: "openai", voiceId: "alloy", model: "gpt-4o-mini-tts" })).toEqual([]);
    expect(voiceCatalogueIssues({ provider: "openai", voiceId: "alloy", model: "TTS 1 HD" })).toEqual([
      { field: "voice.model", provider: "openai", value: "TTS 1 HD" },
    ]);
    // An ElevenLabs voice id is the customer's own library id (often a clone), listed nowhere.
    expect(voiceCatalogueIssues({ provider: "elevenlabs", voiceId: "21m00Tcm4TlvDq8ikWAM", model: "eleven_turbo_v2_5" })).toEqual([]);
    expect(voiceCatalogueIssues({ provider: "elevenlabs", voiceId: "my-cloned-voice" })).toEqual([]);
  });

  it("judges every fallback voice, because an outage would make it speak", () => {
    expect(voiceCatalogueIssues({
      provider: "openai",
      voiceId: "alloy",
      fallbackPlan: { voices: [{ provider: "openai", voiceId: "nova" }, { provider: "deepgram", voiceId: "clara" }] },
    })).toEqual([{ field: "voice.fallbackPlan.voices[1].voiceId", provider: "deepgram", value: "clara" }]);
  });

  it("throws a 422 carrying every issue", () => {
    try {
      assertVoicePublishable({ voice: { provider: "deepgram", voiceId: "clara" } });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const apiError = error as ApiError;
      expect(apiError.statusCode).toBe(422);
      expect(apiError.code).toBe("VOICE_NOT_IN_CATALOG");
      expect(apiError.details).toEqual({ issues: [{ field: "voice.voiceId", provider: "deepgram", value: "clara" }] });
    }
  });
});
