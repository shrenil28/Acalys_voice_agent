import { describe, expect, it } from "vitest";
import { VoiceConfigSchema, mergeVoicePatch } from "../../src/modules/assistants/assistant.schemas.js";
import { resolveSpeechPlan } from "../../src/modules/runtime/speech/speech-plan.js";

const base: { provider: string; voiceId: string; name: string } = { provider: "deepgram", voiceId: "thalia", name: "Thalia" };

describe("voice chunk, format and caching settings", () => {
  it("accepts Vapi's full chunk and format plan shape", () => {
    const parsed = VoiceConfigSchema.parse({
      ...base,
      cachingEnabled: false,
      chunkPlan: {
        enabled: true, minCharacters: 12, punctuationBoundaries: [".", "||", "。"],
        formatPlan: {
          enabled: true, numberToDigitsCutoff: 9999, formattersEnabled: ["number", "dollarAmount"],
          replacements: [
            { type: "exact", key: "Acalys", value: "ah-kay-lis", replaceAllEnabled: true },
            { type: "regex", regex: "(\\d{3})(\\d{4})", value: "$1 $2", options: [{ type: "ignore-case", enabled: true }] },
          ],
        },
      },
    });
    expect(parsed.chunkPlan?.formatPlan?.replacements).toHaveLength(2);
    expect(parsed.cachingEnabled).toBe(false);
  });

  it.each([
    ["minCharacters below 1", { chunkPlan: { minCharacters: 0 } }],
    ["minCharacters above 80", { chunkPlan: { minCharacters: 81 } }],
    ["an unknown boundary", { chunkPlan: { punctuationBoundaries: ["~"] } }],
    ["an empty boundary list", { chunkPlan: { punctuationBoundaries: [] } }],
    ["an unknown formatter", { chunkPlan: { formatPlan: { formattersEnabled: ["emoji"] } } }],
    ["a negative cutoff", { chunkPlan: { formatPlan: { numberToDigitsCutoff: -1 } } }],
    ["an unknown field", { chunkPlan: { chunkSize: 10 } }],
    ["a replacement value over 1000", { chunkPlan: { formatPlan: { replacements: [{ type: "exact", key: "a", value: "x".repeat(1001) }] } } }],
    ["more than 20 replacements", { chunkPlan: { formatPlan: { replacements: Array.from({ length: 21 }, () => ({ type: "exact", key: "a", value: "b" })) } } }],
    ["an invalid regex", { chunkPlan: { formatPlan: { replacements: [{ type: "regex", regex: "(", value: "b" }] } } }],
    ["a catastrophically backtracking regex", { chunkPlan: { formatPlan: { replacements: [{ type: "regex", regex: "(a+)+$", value: "b" }] } } }],
  ])("refuses %s", (_name, extra) => {
    expect(VoiceConfigSchema.safeParse({ ...base, ...extra }).success).toBe(false);
  });

  it("keeps chunk and caching settings when a patch switches provider, since they apply to any voice", () => {
    const merged = mergeVoicePatch(
      { ...base, model: "aura-2", cachingEnabled: false, chunkPlan: { minCharacters: 10 } },
      { provider: "openai", voiceId: "alloy", name: "Alloy" },
    );
    expect(merged).toMatchObject({ provider: "openai", cachingEnabled: false, chunkPlan: { minCharacters: 10 } });
    expect(merged).not.toHaveProperty("model");
  });

  describe("resolving a stored plan for the runtime", () => {
    it("fills Vapi's defaults", () => {
      expect(resolveSpeechPlan({}, "en-US")).toMatchObject({
        chunking: { enabled: true, minCharacters: 30 },
        format: { enabled: true, numberToDigitsCutoff: 2025, replacements: [] },
        language: "en-US",
      });
    });

    it("turns formatting off whenever chunking is off, as Vapi documents", () => {
      expect(resolveSpeechPlan({ chunkPlan: { enabled: false, formatPlan: { enabled: true } } }).format.enabled).toBe(false);
    });
  });
});
