import { createHash } from "node:crypto";
import type { ParsedDocument, ParsedPage } from "./parsers/document-parser.js";

/**
 * Chunking: one normalized document in, an ordered, bounded, deterministic chunk set out.
 *
 * Deterministic is the load-bearing word. Chunk identity is (file, processing version,
 * ordinal), so a worker that crashes halfway and is retried under the same processing
 * version must produce byte-identical chunks at the same ordinals, or the retry writes a
 * different document over half an old one. Nothing here reads a clock, a random source, or
 * any state outside its arguments.
 */

export type ChunkConfig = {
  /** Target chunk size in characters. Prose is split near this, never far past it. */
  readonly targetCharacters: number;
  /** Characters repeated from the previous chunk, so a fact spanning a boundary survives. */
  readonly overlapCharacters: number;
  readonly maxChunks: number;
};

export type DocumentChunk = {
  readonly index: number;
  readonly content: string;
  readonly charCount: number;
  readonly tokenEstimate: number;
  readonly checksumSha256: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly pageStart: number | null;
  readonly pageEnd: number | null;
};

export type ChunkingResult = {
  readonly chunks: readonly DocumentChunk[];
  readonly truncated: boolean;
};

export const DEFAULT_CHUNK_CONFIG: ChunkConfig = {
  targetCharacters: 1_200,
  overlapCharacters: 150,
  maxChunks: 20_000,
};

/** The hard ceiling; matches `file_chunks_content_chk` so a chunk can always be stored. */
export const MAX_CHUNK_CHARACTERS = 32_768;

export class ChunkConfigError extends Error {}

/**
 * Validates a chunk configuration into one that cannot produce a pathological run.
 *
 * The overlap check is the important one: an overlap at or above the target means each
 * chunk re-reads everything the previous one covered, the cursor advances by zero or less,
 * and the loop below produces chunks until it hits `maxChunks` -- a configuration value
 * turning into a million-row insert. It is rejected rather than clamped, because silently
 * changing what an operator asked for is worse than telling them it is impossible.
 */
export function normalizeChunkConfig(input: Partial<ChunkConfig> | undefined, maxChunksCeiling: number): ChunkConfig {
  const targetCharacters = input?.targetCharacters ?? DEFAULT_CHUNK_CONFIG.targetCharacters;
  const overlapCharacters = input?.overlapCharacters ?? DEFAULT_CHUNK_CONFIG.overlapCharacters;
  const maxChunks = Math.min(input?.maxChunks ?? DEFAULT_CHUNK_CONFIG.maxChunks, maxChunksCeiling);

  if (!Number.isInteger(targetCharacters) || targetCharacters < 100 || targetCharacters > MAX_CHUNK_CHARACTERS) {
    throw new ChunkConfigError(`targetCharacters must be an integer between 100 and ${MAX_CHUNK_CHARACTERS}.`);
  }
  if (!Number.isInteger(overlapCharacters) || overlapCharacters < 0) {
    throw new ChunkConfigError("overlapCharacters must be a non-negative integer.");
  }
  if (overlapCharacters * 2 >= targetCharacters) {
    throw new ChunkConfigError("overlapCharacters must be less than half of targetCharacters.");
  }
  if (!Number.isInteger(maxChunks) || maxChunks < 1) {
    throw new ChunkConfigError("maxChunks must be a positive integer.");
  }
  return { targetCharacters, overlapCharacters, maxChunks };
}

/**
 * Boundary preference, strongest first: paragraph break, then sentence end, then any
 * whitespace. Splitting mid-word makes both halves retrieve badly, and splitting mid-
 * sentence makes the chunk read as a fragment to whatever consumes it later.
 */
const BOUNDARY_PATTERNS: readonly RegExp[] = [
  /\n\s*\n/g,
  /[.!?][)"'\]]?\s/g,
  /\s/g,
];

/**
 * How far back from the target a boundary may be before splitting flat is better.
 *
 * Exported because it determines the WORST-CASE stride, and therefore the largest number of
 * chunks a document of a given length can legitimately produce. A test that wants to bound
 * the chunk count has to derive it from this rather than restate it.
 */
export const BOUNDARY_SEARCH_RATIO = 0.35;

/** The smallest distance the cursor is guaranteed to advance under a given configuration. */
export function minimumChunkStride(config: ChunkConfig): number {
  return Math.max(1, Math.floor(config.targetCharacters * (1 - BOUNDARY_SEARCH_RATIO)) - config.overlapCharacters);
}

export function chunkDocument(document: ParsedDocument, config: ChunkConfig): ChunkingResult {
  const text = document.text;
  const chunks: DocumentChunk[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    if (chunks.length >= config.maxChunks) {
      return { chunks, truncated: true };
    }

    const hardEnd = Math.min(cursor + config.targetCharacters, text.length);
    const end = hardEnd >= text.length ? text.length : findBoundary(text, cursor, hardEnd, config.targetCharacters);
    const content = text.slice(cursor, end).trim();

    if (content.length > 0) {
      const startOffset = cursor + text.slice(cursor, end).indexOf(content[0]!);
      const pages = pageRangeFor(document.pages, startOffset, startOffset + content.length);
      chunks.push({
        index: chunks.length,
        content,
        charCount: content.length,
        tokenEstimate: estimateTokens(content),
        checksumSha256: createHash("sha256").update(content, "utf8").digest("hex"),
        startOffset,
        endOffset: startOffset + content.length,
        pageStart: pages?.start ?? null,
        pageEnd: pages?.end ?? null,
      });
    }

    /**
     * The document is finished when a chunk reaches its end.
     *
     * This check is load-bearing, not tidiness. Overlap only means anything BETWEEN
     * chunks; applying it after the last one steps the cursor back into text already
     * covered, and because `Math.max(cursor + 1, ...)` then guarantees progress of a single
     * character, the loop emits one near-duplicate chunk per character until it reaches the
     * end. A 170-character document produced 151 chunks that way, and every document -- not
     * just short ones -- got the same cascade off its final chunk.
     */
    if (end >= text.length) break;

    // Guaranteed forward progress. `normalizeChunkConfig` already makes the overlap less
    // than half the target, so this max() is a belt-and-braces stop against an infinite
    // loop rather than the primary control -- but an infinite loop here would be a worker
    // that never releases its lease, so it is worth both.
    const next = Math.max(cursor + 1, end - config.overlapCharacters);
    if (next <= cursor) break;
    cursor = next;
  }

  return { chunks, truncated: false };
}

function findBoundary(text: string, start: number, hardEnd: number, target: number): number {
  const earliest = start + Math.floor(target * (1 - BOUNDARY_SEARCH_RATIO));
  const window = text.slice(start, hardEnd);
  for (const pattern of BOUNDARY_PATTERNS) {
    let best = -1;
    // A fresh regex per scan: these are module-level `g` literals and share lastIndex.
    const scanner = new RegExp(pattern.source, "g");
    let match: RegExpExecArray | null;
    while ((match = scanner.exec(window)) !== null) {
      const absolute = start + match.index + match[0].length;
      if (absolute > hardEnd) break;
      if (absolute >= earliest) best = absolute;
      if (match.index === scanner.lastIndex) scanner.lastIndex += 1;
    }
    if (best > start) return best;
  }
  return hardEnd;
}

/** Which parsed pages a character range falls across, when the parser reported any. */
function pageRangeFor(
  pages: readonly ParsedPage[],
  startOffset: number,
  endOffset: number,
): { start: number; end: number } | null {
  if (pages.length === 0) return null;
  let start: number | null = null;
  let end: number | null = null;
  for (const page of pages) {
    if (page.endOffset <= startOffset || page.startOffset >= endOffset) continue;
    start ??= page.pageNumber;
    end = page.pageNumber;
  }
  return start !== null && end !== null ? { start, end } : null;
}

/**
 * Characters-per-token heuristic, not a tokenizer.
 *
 * Stored so a later retrieval slice can budget a context window without re-reading every
 * chunk, and named `estimate` everywhere it appears so nothing mistakes it for exact. A
 * real tokenizer would tie chunk metadata to one model family's vocabulary, which is
 * precisely the coupling the embedding port exists to avoid.
 */
export function estimateTokens(content: string): number {
  return Math.max(1, Math.ceil(content.length / 4));
}
