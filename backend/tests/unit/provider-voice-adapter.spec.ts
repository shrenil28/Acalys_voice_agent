import { describe, expect, it } from "vitest";
import { splitForSynthesis } from "../../src/modules/runtime/adapters/provider-voice-adapter.js";

describe("runtime voice synthesis chunking", () => {
  it("preserves short text and trims transport-only outer whitespace", () => {
    expect(splitForSynthesis("  Hello there.  ")).toEqual(["Hello there."]);
    expect(splitForSynthesis("   ")).toEqual([]);
  });

  it("keeps every provider request bounded without dropping or reordering words", () => {
    const text = Array.from({ length: 900 }, (_, index) => `word${index}`).join(" ");
    const chunks = splitForSynthesis(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 1_800)).toBe(true);
    expect(chunks.join(" ")).toBe(text);
  });

  it("prefers semantic sentence boundaries near the request limit", () => {
    const first = `${"a".repeat(1_200)}.`;
    const text = `${first} ${"b".repeat(900)}`;
    expect(splitForSynthesis(text)).toEqual([first, "b".repeat(900)]);
  });
});
