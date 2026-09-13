import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/common/errors/api-error.js";
import { CATALOGUED_KINDS } from "../../src/modules/model-catalog/model-registry.js";
import {
  HIPAA_ELIGIBLE_PROVIDERS,
  HIPAA_REFERENCE_PROVIDERS,
  HIPAA_REFERENCE_PROVIDERS_NOT_CATALOGUED,
  assertProviderCompliance,
  handoffOverrideLayers,
  overrideLayerComplianceIssues,
  providerComplianceIssues,
  providerSelectionsWrittenBy,
} from "../../src/modules/model-catalog/provider-compliance.js";
import { providerEntry } from "../../src/modules/provider-catalog/provider-registry.js";

describe("HIPAA provider eligibility", () => {
  it("names only providers that exist and serve that kind", () => {
    for (const kind of CATALOGUED_KINDS) {
      for (const providerKey of HIPAA_ELIGIBLE_PROVIDERS[kind]) {
        expect(providerEntry(providerKey)?.kinds.some((served) => served.kind === kind), `${kind}:${providerKey}`).toBe(true);
      }
    }
  });

  it("places every reference entry: eligible under its Acalys key, or recorded as not catalogued", () => {
    // A provider added to the reference list later fails here until it is placed.
    const eligibleCount = CATALOGUED_KINDS.reduce((sum, kind) => sum + HIPAA_ELIGIBLE_PROVIDERS[kind].size, 0);
    const referenceCount = CATALOGUED_KINDS.reduce((sum, kind) => sum + HIPAA_REFERENCE_PROVIDERS[kind].length, 0);
    expect(eligibleCount + Object.keys(HIPAA_REFERENCE_PROVIDERS_NOT_CATALOGUED).length).toBe(referenceCount);
    for (const reason of Object.values(HIPAA_REFERENCE_PROVIDERS_NOT_CATALOGUED)) expect(reason.length).toBeGreaterThan(40);
  });

  it("maps the reference spellings onto Acalys keys", () => {
    expect([...HIPAA_ELIGIBLE_PROVIDERS.model].sort()).toEqual(
      ["anthropic", "anthropic-bedrock", "azure-openai", "custom-llm", "google", "openai", "together", "xai"],
    );
    expect([...HIPAA_ELIGIBLE_PROVIDERS.voice].sort()).toEqual(["acalys", "azure", "cartesia", "deepgram", "elevenlabs", "rime", "xai"]);
    expect([...HIPAA_ELIGIBLE_PROVIDERS.transcriber].sort()).toEqual(["azure", "cartesia", "deepgram", "soniox", "xai"]);
  });
});

describe("provider compliance issues", () => {
  const eligible = {
    transcriber: { provider: "deepgram" },
    model: { provider: "openai" },
    voice: { provider: "acalys", fallbackPlan: { voices: [{ provider: "elevenlabs" }] } },
  };

  it("never refuses anything when the mode is off", () => {
    expect(providerComplianceIssues("off", { model: { provider: "groq" }, voice: { provider: "openai" } })).toEqual([]);
  });

  it("accepts an all-eligible configuration in HIPAA mode", () => {
    expect(providerComplianceIssues("hipaa", eligible)).toEqual([]);
  });

  it("names each non-eligible field, including a fallback voice by position", () => {
    expect(providerComplianceIssues("hipaa", {
      transcriber: { provider: "gladia" },
      model: { provider: "groq" },
      // OpenAI is eligible as a model but NOT as a voice: eligibility is per kind.
      voice: { provider: "openai", fallbackPlan: { voices: [{ provider: "deepgram" }, { provider: "playht" }] } },
    })).toEqual([
      { field: "transcriber.provider", kind: "transcriber", provider: "gladia" },
      { field: "model.provider", kind: "model", provider: "groq" },
      { field: "voice.provider", kind: "voice", provider: "openai" },
      { field: "voice.fallbackPlan.voices[1].provider", kind: "voice", provider: "playht" },
    ]);
  });

  it("judges only the selections it is given, which is how a save judges only what it sets", () => {
    expect(providerComplianceIssues("hipaa", { voice: { provider: "playht" } })).toHaveLength(1);
    expect(providerComplianceIssues("hipaa", { voice: {} })).toEqual([]);
    expect(providerComplianceIssues("hipaa", {})).toEqual([]);
  });

  it("tags issues with the Squad member they belong to", () => {
    expect(providerComplianceIssues("hipaa", { model: { provider: "groq" } }, "billing")).toEqual([
      { field: "model.provider", kind: "model", provider: "groq", member: "billing" },
    ]);
  });

  it("refuses the custom transcriber and voice, which the reference list does not include", () => {
    expect(providerComplianceIssues("hipaa", { transcriber: { provider: "custom" }, voice: { provider: "custom" } })).toHaveLength(2);
  });

  describe("override layers", () => {
    it("judges every provider an override document could make active, naming its layer", () => {
      expect(overrideLayerComplianceIssues("hipaa", [
        { path: "assistantOverrides", document: { voice: { provider: "openai", fallbackPlan: { voices: [{ provider: "playht" }] } } } },
        { path: "squad.overrides", document: { model: { provider: "groq" } } },
        { path: "assistantOverrides", document: { transcriber: { provider: "deepgram" } }, member: "billing" },
      ])).toEqual([
        { field: "assistantOverrides.voice.provider", kind: "voice", provider: "openai" },
        { field: "assistantOverrides.voice.fallbackPlan.voices[0].provider", kind: "voice", provider: "playht" },
        { field: "squad.overrides.model.provider", kind: "model", provider: "groq" },
      ]);
    });

    it("ignores a layer that is not an object, which selects nothing", () => {
      expect(overrideLayerComplianceIssues("hipaa", [
        { path: "assistantOverrides", document: null },
        { path: "assistantOverrides", document: ["voice"] },
        { path: "assistantOverrides", document: "voice" },
      ])).toEqual([]);
    });

    it("extracts every handoff destination's overrides, by position", () => {
      const layers = handoffOverrideLayers([
        { destinations: [{ assistantOverrides: {}, squadOverrides: { voice: { provider: "openai" } } }] },
        { destinations: [{ assistantOverrides: { model: { provider: "groq" } } }, { kind: "member" }] },
      ], "greeter");
      expect(overrideLayerComplianceIssues("hipaa", layers)).toEqual([
        { field: "handoffTools[0].destinations[0].squadOverrides.voice.provider", kind: "voice", provider: "openai", member: "greeter" },
        { field: "handoffTools[1].destinations[0].assistantOverrides.model.provider", kind: "model", provider: "groq", member: "greeter" },
      ]);
    });

    it("tolerates a malformed handoff tool list rather than throwing past the compliance decision", () => {
      expect(handoffOverrideLayers(undefined)).toEqual([]);
      expect(handoffOverrideLayers([null, { destinations: "x" }])).toEqual([]);
    });
  });

  describe("selections a write makes", () => {
    const next = {
      transcriber: { provider: "gladia" },
      model: { provider: "groq" },
      voice: { provider: "playht", fallbackPlan: { voices: [{ provider: "openai" }] } },
    };

    it("selects nothing when the write sets no provider, so an older Assistant stays editable", () => {
      const written = providerSelectionsWrittenBy({ voice: { speed: 1.1 } as never, model: { temperature: 0.2 } as never }, next);
      expect(providerComplianceIssues("hipaa", written)).toEqual([]);
    });

    it("judges a provider the write sets, using the merged value that would be stored", () => {
      const written = providerSelectionsWrittenBy({ model: { provider: "groq" } }, next);
      expect(providerComplianceIssues("hipaa", written)).toEqual([{ field: "model.provider", kind: "model", provider: "groq" }]);
    });

    it("judges every fallback voice when the write sets the fallback plan, without judging the primary", () => {
      const written = providerSelectionsWrittenBy({ voice: { fallbackPlan: { voices: [{ provider: "openai" }] } } }, next);
      expect(providerComplianceIssues("hipaa", written)).toEqual([
        { field: "voice.fallbackPlan.voices[0].provider", kind: "voice", provider: "openai" },
      ]);
    });
  });

  it("throws a 422 carrying the mode and the issues, and nothing for a clean result", () => {
    expect(() => assertProviderCompliance("hipaa", [])).not.toThrow();
    try {
      assertProviderCompliance("hipaa", providerComplianceIssues("hipaa", { model: { provider: "groq" } }));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const apiError = error as ApiError;
      expect(apiError.statusCode).toBe(422);
      expect(apiError.code).toBe("PROVIDER_NOT_COMPLIANT");
      expect(apiError.details).toEqual({
        mode: "hipaa",
        issues: [{ field: "model.provider", kind: "model", provider: "groq" }],
      });
    }
  });
});
