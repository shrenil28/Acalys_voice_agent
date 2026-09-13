import { describe, expect, it } from "vitest";
import {
  DEEPGRAM_VOICES,
  deepgramVoiceModelId,
  parseDeepgramVoiceModelId,
} from "../../src/modules/model-catalog/deepgram-voices.js";

describe("Deepgram voice ids", () => {
  it("builds Deepgram's combined id from a bare voice name, defaulting to aura-2", () => {
    expect(deepgramVoiceModelId({ voiceId: "thalia" })).toBe("aura-2-thalia-en");
    expect(deepgramVoiceModelId({ voiceId: "thalia", model: "aura-2" })).toBe("aura-2-thalia-en");
    expect(deepgramVoiceModelId({ voiceId: "asteria", model: "aura" })).toBe("aura-asteria-en");
  });

  it("uses the voice's own language, which the name alone does not reveal", () => {
    expect(deepgramVoiceModelId({ voiceId: "celeste" })).toBe("aura-2-celeste-es");
    expect(deepgramVoiceModelId({ voiceId: "fabian" })).toBe("aura-2-fabian-de");
    expect(deepgramVoiceModelId({ voiceId: "uzume" })).toBe("aura-2-uzume-ja");
  });

  it("keeps a stored combined id exactly as written, in either field", () => {
    expect(deepgramVoiceModelId({ voiceId: "aura-2-thalia-en" })).toBe("aura-2-thalia-en");
    expect(deepgramVoiceModelId({ voiceId: "ignored", model: "aura-2-orion-en" })).toBe("aura-2-orion-en");
  });

  it("names nothing Deepgram does not list", () => {
    expect(deepgramVoiceModelId({ voiceId: "clara" })).toBeUndefined();
    // Aura-2-only voice asked for on the first generation.
    expect(deepgramVoiceModelId({ voiceId: "thalia", model: "aura" })).toBeUndefined();
    expect(deepgramVoiceModelId({ voiceId: "thalia", model: "aura-3" })).toBeUndefined();
    // A well-formed id with the wrong language suffix is not a Deepgram voice.
    expect(parseDeepgramVoiceModelId("aura-2-thalia-es")).toBeUndefined();
    expect(parseDeepgramVoiceModelId("aura-2-thalia-en")).toEqual({ model: "aura-2", voiceId: "thalia", language: "en" });
  });

  it("records Deepgram's documented voices, with Aura-1 English only", () => {
    // Counts from https://developers.deepgram.com/docs/tts-models on 14 September 2026. A change
    // here should be a deliberate edit against that page, not an accident.
    expect(Object.keys(DEEPGRAM_VOICES.aura)).toHaveLength(12);
    expect(Object.keys(DEEPGRAM_VOICES["aura-2"])).toHaveLength(90);
    expect(new Set(Object.values(DEEPGRAM_VOICES.aura))).toEqual(new Set(["en"]));
  });
});
