import { describe, expect, it } from "vitest";
import { MAX_SEGMENT_CHARS, SpeechSegmenter } from "../../src/modules/runtime/speech-segmenter.js";

function segmentAll(deltas: readonly string[]): string[] {
  const segmenter = new SpeechSegmenter();
  return [...deltas.flatMap((delta) => segmenter.push(delta)), ...segmenter.flush()];
}

describe("speech segmentation", () => {
  it("cuts a reply at sentence ends", () => {
    expect(segmentAll(["Your order shipped yesterday. It should arrive by Friday! Anything else?"])).toEqual([
      "Your order shipped yesterday.",
      "It should arrive by Friday!",
      "Anything else?",
    ]);
  });

  it("produces the same segments however the stream was chunked", () => {
    // Determinism is what makes the heard prefix independent of network timing.
    const text = "Your order shipped yesterday. It should arrive by Friday! Anything else I can check?";
    const whole = segmentAll([text]);
    const byCharacter = segmentAll([...text]);
    const byOddChunks = segmentAll([text.slice(0, 7), text.slice(7, 31), text.slice(31, 32), text.slice(32)]);
    expect(byCharacter).toEqual(whole);
    expect(byOddChunks).toEqual(whole);
  });

  it("does not speak a tiny fragment like an abbreviation on its own", () => {
    expect(segmentAll(["Dr. Smith will call you back within the hour. Thanks for waiting."])).toEqual([
      "Dr. Smith will call you back within the hour.",
      "Thanks for waiting.",
    ]);
  });

  it("releases a segment only once its sentence end has arrived", () => {
    const segmenter = new SpeechSegmenter();
    expect(segmenter.push("Your order shipped yesterday")).toEqual([]);
    expect(segmenter.push(".")).toEqual([]);
    // The end is only certain once the whitespace after the period arrives.
    expect(segmenter.push(" It")).toEqual(["Your order shipped yesterday."]);
    expect(segmenter.flush()).toEqual(["It"]);
  });

  it("cuts a run-on sentence at a space once it reaches the cap", () => {
    const words = Array.from({ length: 200 }, (_, index) => `word${index}`).join(" ");
    const segments = segmentAll([words]);
    expect(segments.length).toBeGreaterThan(1);
    expect(segments.every((segment) => segment.length <= MAX_SEGMENT_CHARS)).toBe(true);
    // Nothing dropped, nothing reordered.
    expect(segments.join(" ")).toBe(words);
  });

  it("treats a newline as a sentence end and never emits blank segments", () => {
    expect(segmentAll(["First line of the reply here\n\n\nSecond line of the reply here\n"])).toEqual([
      "First line of the reply here",
      "Second line of the reply here",
    ]);
    expect(segmentAll(["   ", "\n"])).toEqual([]);
  });
});
