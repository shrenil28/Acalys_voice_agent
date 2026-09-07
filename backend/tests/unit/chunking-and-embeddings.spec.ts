import { describe, expect, it } from "vitest";
import {
  ChunkConfigError, DEFAULT_CHUNK_CONFIG, MAX_CHUNK_CHARACTERS,
  chunkDocument, estimateTokens, minimumChunkStride, normalizeChunkConfig,
} from "../../src/modules/files/ingestion/chunker.js";
import { normalizeDocumentText } from "../../src/modules/files/ingestion/parsers/document-parser.js";
import { TextDocumentParser, jsonDepth } from "../../src/modules/files/ingestion/parsers/text-parser.js";
import { DeterministicEmbeddingProvider, tokenize } from "../../src/modules/knowledge-bases/embeddings/deterministic-embedding-provider.js";
import { decodeEmbedding, dotProduct, encodeEmbedding, normalizeVector } from "../../src/modules/knowledge-bases/embeddings/embedding-provider.js";

const limits = { maxCharacters: 4_000_000, maxPdfPages: 2_000 };
const document = (text: string) => ({ parserId: "test", text, pages: [], notices: [] });

describe("chunk configuration", () => {
  it("rejects an overlap that would stop the cursor advancing", () => {
    // The failure this prevents is not a bad chunk: it is a configuration value that makes
    // the loop emit chunks until it hits maxChunks, turning a setting into a huge insert.
    expect(() => normalizeChunkConfig({ targetCharacters: 200, overlapCharacters: 200 }, 20_000)).toThrow(ChunkConfigError);
    expect(() => normalizeChunkConfig({ targetCharacters: 200, overlapCharacters: 150 }, 20_000)).toThrow(ChunkConfigError);
    expect(() => normalizeChunkConfig({ targetCharacters: 200, overlapCharacters: 100 }, 20_000)).toThrow(ChunkConfigError);
    expect(normalizeChunkConfig({ targetCharacters: 200, overlapCharacters: 99 }, 20_000).overlapCharacters).toBe(99);
  });

  it("rejects a target outside what a chunk row can hold", () => {
    expect(() => normalizeChunkConfig({ targetCharacters: 99 }, 20_000)).toThrow(ChunkConfigError);
    expect(() => normalizeChunkConfig({ targetCharacters: MAX_CHUNK_CHARACTERS + 1 }, 20_000)).toThrow(ChunkConfigError);
    expect(() => normalizeChunkConfig({ targetCharacters: 1_000.5 }, 20_000)).toThrow(ChunkConfigError);
    expect(() => normalizeChunkConfig({ overlapCharacters: -1 }, 20_000)).toThrow(ChunkConfigError);
  });

  it("clamps the chunk ceiling to the deployment limit rather than trusting the request", () => {
    expect(normalizeChunkConfig({ maxChunks: 1_000_000 }, 500).maxChunks).toBe(500);
    expect(normalizeChunkConfig(undefined, 20_000)).toEqual(DEFAULT_CHUNK_CONFIG);
  });
});

describe("chunking", () => {
  const prose = Array.from({ length: 60 },
    (_, i) => `Sentence ${i} explains how Acalys routes a call between squad members.`).join(" ");

  it("is deterministic: the same input yields byte-identical chunks", () => {
    const config = normalizeChunkConfig({ targetCharacters: 300, overlapCharacters: 50 }, 20_000);
    const first = chunkDocument(document(prose), config);
    const second = chunkDocument(document(prose), config);
    expect(second).toEqual(first);
    // Determinism is what makes a crashed attempt converge on retry rather than duplicate.
    expect(first.chunks.map((chunk) => chunk.checksumSha256))
      .toEqual(second.chunks.map((chunk) => chunk.checksumSha256));
  });

  it("produces dense ordinals whose metadata describes their own content", () => {
    const { chunks } = chunkDocument(document(prose), normalizeChunkConfig({ targetCharacters: 250, overlapCharacters: 40 }, 20_000));
    expect(chunks.map((chunk) => chunk.index)).toEqual(chunks.map((_, index) => index));
    for (const chunk of chunks) {
      expect(chunk.charCount).toBe(chunk.content.length);
      expect(chunk.endOffset).toBeGreaterThan(chunk.startOffset);
      expect(chunk.endOffset - chunk.startOffset).toBe(chunk.content.length);
      expect(chunk.content).toBe(chunk.content.trim());
      expect(chunk.tokenEstimate).toBeGreaterThan(0);
    }
  });

  /**
   * Chunk COUNT, not just chunk validity.
   *
   * The original tests asserted determinism, dense ordinals and per-chunk metadata, and all
   * of them passed while the chunker emitted one near-duplicate chunk per character off the
   * end of every document. Nothing here checked how many chunks a document should produce,
   * so nothing noticed.
   */
  it("produces exactly one chunk for a document shorter than the target", () => {
    const short = "Customers may request a refund within thirty days of purchase.";
    const config = normalizeChunkConfig({ targetCharacters: 1_200, overlapCharacters: 150 }, 20_000);
    const { chunks } = chunkDocument(document(short), config);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.content).toBe(short);
  });

  it("does not emit extra chunks off the end of a document", () => {
    const config = normalizeChunkConfig({ targetCharacters: 300, overlapCharacters: 50 }, 20_000);
    const { chunks } = chunkDocument(document(prose), config);

    // The bound comes from the WORST-CASE stride, because boundary seeking legitimately
    // ends a chunk early to land on a sentence break. A tail cascade advances one character
    // at a time and blows past this by roughly the overlap size.
    const upperBound = Math.ceil(prose.length / minimumChunkStride(config)) + 1;
    expect(chunks.length).toBeLessThanOrEqual(upperBound);

    // Exactly one chunk reaches the end of the document.
    const atEnd = chunks.filter((chunk) => chunk.endOffset >= prose.trimEnd().length);
    expect(atEnd).toHaveLength(1);
    // And no two chunks are identical.
    expect(new Set(chunks.map((chunk) => chunk.checksumSha256)).size).toBe(chunks.length);
  });

  it("honours the chunk ceiling and reports that it truncated", () => {
    const result = chunkDocument(document(prose), normalizeChunkConfig({ targetCharacters: 100, overlapCharacters: 10, maxChunks: 3 }, 20_000));
    expect(result.chunks).toHaveLength(3);
    expect(result.truncated).toBe(true);
  });

  it("prefers a paragraph boundary over a mid-sentence split", () => {
    const text = `${"a".repeat(180)}\n\n${"b".repeat(400)}`;
    const { chunks } = chunkDocument(document(text), normalizeChunkConfig({ targetCharacters: 250, overlapCharacters: 20 }, 20_000));
    // The first chunk stops at the blank line rather than eating into the next paragraph.
    expect(chunks[0]!.content).toBe("a".repeat(180));
  });

  it("terminates on pathological input rather than looping", () => {
    // No whitespace at all: there is no boundary to find, so the flat split must still make
    // progress. A non-advancing cursor here would be an infinite loop holding a job lease.
    const unbroken = "x".repeat(5_000);
    const result = chunkDocument(document(unbroken), normalizeChunkConfig({ targetCharacters: 200, overlapCharacters: 20 }, 20_000));
    expect(result.chunks.length).toBeGreaterThan(0);
    expect(result.chunks.every((chunk) => chunk.content.length <= 200)).toBe(true);
    // Bounded, not merely non-empty. Before the tail-cascade fix this was ~200.
    const config = normalizeChunkConfig({ targetCharacters: 200, overlapCharacters: 20 }, 20_000);
    expect(result.chunks.length).toBeLessThanOrEqual(Math.ceil(5_000 / minimumChunkStride(config)) + 1);
    expect(chunkDocument(document(""), DEFAULT_CHUNK_CONFIG).chunks).toEqual([]);
    expect(chunkDocument(document("   \n\n  "), DEFAULT_CHUNK_CONFIG).chunks).toEqual([]);
  });

  it("attributes a chunk to the pages it spans", () => {
    const paged = {
      parserId: "pdf", notices: [],
      text: `${"p".repeat(100)}\n\n${"q".repeat(100)}`,
      pages: [
        { pageNumber: 1, startOffset: 0, endOffset: 100 },
        { pageNumber: 2, startOffset: 102, endOffset: 202 },
      ],
    };
    const { chunks } = chunkDocument(paged, normalizeChunkConfig({ targetCharacters: 1_000, overlapCharacters: 10 }, 20_000));
    expect(chunks[0]!.pageStart).toBe(1);
    expect(chunks[0]!.pageEnd).toBe(2);
  });

  it("estimates tokens monotonically", () => {
    expect(estimateTokens("a")).toBe(1);
    expect(estimateTokens("a".repeat(400))).toBeGreaterThan(estimateTokens("a".repeat(100)));
  });
});

describe("text normalization and parsing", () => {
  it("collapses line endings and strips control bytes", () => {
    expect(normalizeDocumentText("a\r\nb\rc")).toBe("a\nb\nc");
    // NUL and BEL cannot reach a text column, so they are removed before they can fail an
    // insert at the very end of an expensive pipeline.
    expect(normalizeDocumentText("a\u0000\u0007bc")).toBe("abc");
    // Tab and newline are document structure, not noise.
    expect(normalizeDocumentText("a\tb")).toBe("a\tb");
    expect(normalizeDocumentText("a\n\n\n\n\nb")).toBe("a\n\nb");
    expect(normalizeDocumentText("  padded  ")).toBe("padded");
  });

  it("refuses text that is not valid UTF-8", async () => {
    const parser = new TextDocumentParser("text");
    await expect(parser.parse(Buffer.from([0xff, 0xfe, 0xfd, 0xfc]), limits)).rejects.toMatchObject({ code: "text_not_utf8" });
  });

  it("ingests invalid JSON as plain text instead of failing the file", async () => {
    const parsed = await new TextDocumentParser("json").parse(Buffer.from("{not valid json"), limits);
    expect(parsed.text).toBe("{not valid json");
    expect(parsed.notices.join(" ")).toContain("not valid JSON");
  });

  it("bounds JSON nesting before serializing it", async () => {
    // Deep nesting is cheap to upload and a stack overflow to walk. Depth is checked first.
    let deep: unknown = "leaf";
    for (let i = 0; i < 200; i += 1) deep = [deep];
    const parsed = await new TextDocumentParser("json").parse(Buffer.from(JSON.stringify(deep)), limits);
    expect(parsed.notices.join(" ")).toContain("nesting exceeded");
    expect(jsonDepth(deep, 0, 64)).toBeGreaterThan(64);
  });

  it("truncates at the parsing ceiling and says so", async () => {
    const parsed = await new TextDocumentParser("text").parse(Buffer.from("x".repeat(5_000)), { ...limits, maxCharacters: 1_000 });
    expect(parsed.text).toHaveLength(1_000);
    expect(parsed.notices.join(" ")).toContain("truncated");
  });

  it("fails a file with no extractable text", async () => {
    await expect(new TextDocumentParser("text").parse(Buffer.from("   \n\n  "), limits))
      .rejects.toMatchObject({ code: "no_extractable_text" });
  });
});

describe("embeddings", () => {
  const provider = new DeterministicEmbeddingProvider("acalys-hash-v1", 256);

  it("round-trips a vector through its stored byte form", () => {
    const vector = normalizeVector(Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
    const encoded = encodeEmbedding(vector);
    // The width invariant the database CHECK enforces.
    expect(encoded.byteLength).toBe(vector.length * 4);
    expect([...decodeEmbedding(encoded, 8)]).toEqual([...vector]);
    expect(() => decodeEmbedding(encoded, 16)).toThrow(/width/);
  });

  it("produces unit vectors, so cosine similarity is a dot product", async () => {
    const { vectors } = await provider.embed(["refund policy for retail customers"]);
    const magnitude = Math.sqrt([...vectors[0]!].reduce((sum, value) => sum + value * value, 0));
    expect(magnitude).toBeCloseTo(1, 5);
    expect(dotProduct(vectors[0]!, vectors[0]!)).toBeCloseTo(1, 5);
  });

  it("scores related text above unrelated text", async () => {
    const { vectors } = await provider.embed([
      "refunds are issued within thirty days of purchase",
      "refund requests are processed in thirty days",
      "the espresso machine grinds beans very finely",
    ]);
    const related = dotProduct(vectors[0]!, vectors[1]!);
    const unrelated = dotProduct(vectors[0]!, vectors[2]!);
    // Lexical, not semantic -- but genuinely discriminating, which is what makes the
    // retrieval tests exercise ranking rather than a mock.
    expect(related).toBeGreaterThan(unrelated);
  });

  it("is deterministic and order sensitive", async () => {
    const [a, b] = await Promise.all([provider.embed(["stable input"]), provider.embed(["stable input"])]);
    expect([...a.vectors[0]!]).toEqual([...b.vectors[0]!]);

    const { vectors } = await provider.embed(["invoice due today", "today due invoice"]);
    // Bigrams give word order weight, so these are related but not identical.
    expect(dotProduct(vectors[0]!, vectors[1]!)).toBeLessThan(0.999);
  });

  it("reports the full model identity, so vector spaces cannot be mixed", () => {
    expect(provider.modelKey).toBe("deterministic:acalys-hash-v1:256");
    expect(new DeterministicEmbeddingProvider("acalys-hash-v1", 512).modelKey).not.toBe(provider.modelKey);
  });

  it("handles a zero-signal input without producing NaN", async () => {
    const { vectors } = await provider.embed(["!!! ???"]);
    expect(tokenize("!!! ???")).toEqual([]);
    // A zero vector scores 0 against everything, which is the correct answer for no signal.
    expect([...vectors[0]!].every((value) => Number.isFinite(value))).toBe(true);
    expect(dotProduct(vectors[0]!, vectors[0]!)).toBe(0);
  });

  it("tokenizes non-Latin scripts as words", () => {
    expect(tokenize("Refund POLICY, thirty-days!")).toEqual(["refund", "policy", "thirty", "days"]);
    expect(tokenize("返金 ポリシー")).toEqual(["返金", "ポリシー"]);
    // Single characters carry too little signal and are dropped.
    expect(tokenize("a bb ccc")).toEqual(["bb", "ccc"]);
  });
});
