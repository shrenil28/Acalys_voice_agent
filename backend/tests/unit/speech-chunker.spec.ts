import { describe, expect, it } from "vitest";
import {
  Chunker, DEFAULT_CHUNKING, MAX_CHUNK_CHARACTERS, type ChunkingOptions,
} from "../../src/modules/runtime/speech/chunker.js";

function chunkAll(deltas: readonly string[], options: ChunkingOptions = DEFAULT_CHUNKING): string[] {
  const chunker = new Chunker(options);
  return [...deltas.flatMap((delta) => chunker.push(delta)), ...chunker.flush()];
}

/** Every way of splitting `text` into deltas must give the same chunks. */
function expectDeterministic(text: string, options: ChunkingOptions = DEFAULT_CHUNKING): string[] {
  const whole = chunkAll([text], options);
  expect(chunkAll([...text], options), "one character at a time").toEqual(whole);
  for (const size of [2, 3, 5, 7, 11]) {
    const deltas: string[] = [];
    for (let at = 0; at < text.length; at += size) deltas.push(text.slice(at, at + size));
    expect(chunkAll(deltas, options), `deltas of ${size}`).toEqual(whole);
  }
  return whole;
}

const sentences = { ...DEFAULT_CHUNKING, minCharacters: 10 };

describe("the speech chunker", () => {
  describe("boundaries", () => {
    it("cuts at sentence marks followed by whitespace, once a chunk reaches the minimum", () => {
      expect(chunkAll(["Your order shipped yesterday. It should arrive by Friday! Anything else?"], sentences)).toEqual([
        "Your order shipped yesterday.",
        "It should arrive by Friday!",
        "Anything else?",
      ]);
    });

    it("uses Vapi's default minimum of 30, so short sentences travel together", () => {
      expect(chunkAll(["Sure. Your order shipped yesterday. It arrives Friday."])).toEqual([
        "Sure. Your order shipped yesterday.",
        "It arrives Friday.",
      ]);
    });

    it("never cuts a decimal, a domain or an abbreviation joined to the next word", () => {
      expect(chunkAll(["The total is 42.50 at example.com today, thanks so much."], sentences)).toEqual([
        "The total is 42.50 at example.com today, thanks so much.",
      ]);
    });

    it("waits for the character after a mark before deciding", () => {
      const chunker = new Chunker(sentences);
      expect(chunker.push("Your order shipped yesterday.")).toEqual([]);
      expect(chunker.push(" It")).toEqual(["Your order shipped yesterday."]);
      expect(chunker.flush()).toEqual(["It"]);
    });

    it("honours only the configured marks", () => {
      const commas = { enabled: true, minCharacters: 5, punctuationBoundaries: [","] };
      expect(chunkAll(["First, second. Third"], commas)).toEqual(["First,", "second. Third"]);
    });

    it("reads a double bar as one mark, not two", () => {
      const bars = { enabled: true, minCharacters: 3, punctuationBoundaries: ["||"] };
      expect(chunkAll(["alpha || beta | gamma"], bars)).toEqual(["alpha ||", "beta | gamma"]);
    });

    it("closes a CJK sentence without whitespace after it", () => {
      expect(expectDeterministic("您的订单已经发货了。预计周五到达。", { ...DEFAULT_CHUNKING, minCharacters: 3 })).toEqual([
        "您的订单已经发货了。",
        "预计周五到达。",
      ]);
    });

    it("treats a newline as a boundary and never emits blank chunks", () => {
      expect(chunkAll(["First line of the reply here\n\n\nSecond line of the reply here\n"], sentences)).toEqual([
        "First line of the reply here",
        "Second line of the reply here",
      ]);
      expect(chunkAll(["   ", "\n"])).toEqual([]);
    });

    it("cuts a run-on reply at whitespace inside the hard cap, dropping and reordering nothing", () => {
      const words = Array.from({ length: 200 }, (_, index) => `word${index}`).join(" ");
      const chunks = expectDeterministic(words);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.every((chunk) => chunk.length <= MAX_CHUNK_CHARACTERS)).toBe(true);
      expect(chunks.join(" ")).toBe(words);
    });
  });

  describe("<flush />", () => {
    it("forces a boundary below the minimum and removes the tag", () => {
      expect(chunkAll(["One moment.<flush /> Let me pull up your account details now."])).toEqual([
        "One moment.",
        "Let me pull up your account details now.",
      ]);
    });

    it("accepts every documented form, case-insensitively and with inner whitespace", () => {
      for (const tag of ["<flush />", "<flush/>", "<flush>", "</flush>", "<FLUSH />", "< flush / >", "< / flush >"]) {
        expect(chunkAll([`Hi there${tag}and welcome back to the line.`]), tag).toEqual(["Hi there", "and welcome back to the line."]);
      }
    });

    it("never speaks a tag that was split across deltas", () => {
      const text = "Hold on<flush />while I check the order status for you today.";
      expect(expectDeterministic(text)).toEqual(["Hold on", "while I check the order status for you today."]);
    });

    it("decides a mark directly before a '<' the same way however the '<' arrives", () => {
      // Found by mutation: a held '<' was once treated as a bound, so a streamed "that.<" cut at
      // "that." while the same text delivered whole did not.
      expectDeterministic("Please hold on while I check that.<b> is not a tag here, thanks for waiting on the line.");
    });

    it("never emits part of a flush tag that straddles the hard cap", () => {
      const run = Array.from({ length: 120 }, (_, index) => `w${index}`).join(" ").slice(0, 390);
      const chunks = expectDeterministic(`${run} <  flush  /> and the rest of the reply follows here.`);
      expect(chunks.join(" ")).not.toMatch(/flush|</);
    });

    it("releases a held '<' as text once it cannot be a tag", () => {
      const chunker = new Chunker(DEFAULT_CHUNKING);
      expect(chunker.push("Values where 3 <")).toEqual([]);
      expect(chunker.push(" 5 are fine and still accepted by the system today. Next")).toEqual([
        "Values where 3 < 5 are fine and still accepted by the system today.",
      ]);
    });

    it("produces nothing for a tag at the start or two tags in a row", () => {
      expect(chunkAll(["<flush /><flush />Hello there<flush /><flush /> friend"])).toEqual(["Hello there", "friend"]);
    });

    it("is inert text when chunking is disabled, as Vapi documents", () => {
      const disabled = { ...DEFAULT_CHUNKING, enabled: false };
      expect(chunkAll(["One moment.<flush /> Let me check. Thanks."], disabled)).toEqual([
        "One moment.<flush /> Let me check. Thanks.",
      ]);
    });
  });

  describe("chunking disabled", () => {
    it("keeps a reply whole, cut only by the hard cap", () => {
      const disabled = { ...DEFAULT_CHUNKING, enabled: false };
      expect(chunkAll(["First sentence here. Second sentence here."], disabled)).toEqual([
        "First sentence here. Second sentence here.",
      ]);
      const long = Array.from({ length: 150 }, (_, index) => `w${index}.`).join(" ");
      const chunks = expectDeterministic(long, disabled);
      expect(chunks.every((chunk) => chunk.length <= MAX_CHUNK_CHARACTERS)).toBe(true);
      expect(chunks.join(" ")).toBe(long);
    });
  });
});
