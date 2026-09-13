import { describe, expect, it } from "vitest";
import { mergeVoicePatch } from "../../src/modules/assistants/assistant.schemas.js";

type Voice = {
  provider: string;
  voiceId: string;
  name: string;
  model?: string;
  speed?: number;
  stability?: number;
  similarityBoost?: number;
  fallbackPlan?: { voices: { provider: string; voiceId: string; name: string }[] };
};

const openai: Voice = {
  provider: "openai",
  voiceId: "alloy",
  name: "Alloy",
  model: "tts-1",
  speed: 1.2,
  fallbackPlan: { voices: [{ provider: "deepgram", voiceId: "thalia", name: "Thalia" }] },
};

describe("voice patch merge", () => {
  it("merges a patch that keeps the provider, like every other section", () => {
    expect(mergeVoicePatch(openai, { voiceId: "nova", name: "Nova" })).toEqual({ ...openai, voiceId: "nova", name: "Nova" });
  });

  it("drops the previous provider's own settings when the provider changes", () => {
    // Without this an OpenAI `tts-1` would ride along onto a Deepgram voice, and publish would
    // refuse a model nobody chose for Deepgram.
    const next = mergeVoicePatch(
      { ...openai, provider: "elevenlabs", model: "eleven_turbo_v2", stability: 0.4, similarityBoost: 0.8 },
      { provider: "deepgram", voiceId: "thalia", name: "Thalia" },
    );
    expect(next).toEqual({
      provider: "deepgram",
      voiceId: "thalia",
      name: "Thalia",
      speed: 1.2,
      fallbackPlan: openai.fallbackPlan,
    });
  });

  it("keeps settings the switching patch restates", () => {
    expect(mergeVoicePatch(openai, { provider: "deepgram", voiceId: "thalia", name: "Thalia", model: "aura-2" }).model).toBe("aura-2");
  });

  it("treats restating the same provider as no switch", () => {
    expect(mergeVoicePatch(openai, { provider: "openai", voiceId: "nova" }).model).toBe("tts-1");
  });

  it("returns the stored voice untouched when there is no patch", () => {
    expect(mergeVoicePatch(openai, undefined)).toBe(openai);
  });
});
