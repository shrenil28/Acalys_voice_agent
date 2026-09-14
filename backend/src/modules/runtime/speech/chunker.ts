/**
 * Cuts a streamed model reply into chunks: the one unit of speech and of truth.
 *
 * A chunk is synthesized, published and confirmed played as a whole, and only confirmed chunks
 * reach conversation history. Formatting never splits or merges chunks, so the boundaries decided
 * here are THE boundaries -- for barge-in truth, for the TTS cache, and for any later speculative
 * synthesis. They must therefore be deterministic: the same text, however it was split across
 * deltas on the wire, always yields the same chunks.
 *
 * Every rule below is decided from buffer content alone. Where the buffer cannot yet tell (a
 * boundary mark whose following character has not arrived, a `<` that may be the start of a flush
 * tag), the chunker waits rather than guessing, and the final flush settles it.
 */

/** Vapi's `punctuationBoundaries` vocabulary. */
export const PUNCTUATION_BOUNDARIES = ["。", "，", ".", "!", "?", ";", ")", "،", "۔", "।", "॥", "|", "||", ",", ":"] as const;
export type PunctuationBoundary = (typeof PUNCTUATION_BOUNDARIES)[number];

/**
 * Used when a plan names no boundaries. Vapi documents only that its default is "balanced per
 * provider"; this is sentence-level for every provider, the behaviour the runtime already had,
 * with the CJK, Arabic and Devanagari sentence marks added. `,` and `:` are left out on purpose:
 * they would make chunks clause-sized and change prosody for every existing Assistant.
 */
export const DEFAULT_PUNCTUATION_BOUNDARIES: readonly PunctuationBoundary[] = [".", "!", "?", ";", "。", "，", "،", "۔", "।", "॥"];

/** Vapi's `minCharacters` default. */
export const DEFAULT_MIN_CHUNK_CHARACTERS = 30;

/**
 * No chunk is ever longer than this, whatever the plan says -- including with chunking disabled.
 * It bounds a voice request, the work any customer regex replacement can do on one chunk, and how
 * much speech a single playout confirmation vouches for.
 */
export const MAX_CHUNK_CHARACTERS = 400;

/** Marks that close a chunk without needing whitespace after them (CJK does not space sentences). */
const SPACELESS_MARKS = new Set<string>(["。", "，"]);

/**
 * Vapi's flush tag forms, `<flush />`, `<flush>` and `</flush>`, case-insensitive. Whitespace inside
 * the tag is bounded (Vapi's documented pattern leaves it unbounded) so a partial tag always
 * resolves within a few characters and can be held back deterministically.
 */
const FLUSH_TAG = /<\s{0,8}flush\s{0,8}\/?\s{0,8}>|<\s{0,8}\/\s{0,8}flush\s{0,8}>/i;
/** A buffer tail that could still grow into a flush tag. */
const FLUSH_PREFIX = /^<\s{0,8}(?:\/\s{0,8})?(?:f(?:l(?:u(?:s(?:h\s{0,8}(?:\/\s{0,8})?)?)?)?)?)?$/i;
const MAX_FLUSH_TAG_LENGTH = 32;

export type ChunkingOptions = {
  enabled: boolean;
  minCharacters: number;
  punctuationBoundaries: readonly string[];
};

export const DEFAULT_CHUNKING: ChunkingOptions = {
  enabled: true,
  minCharacters: DEFAULT_MIN_CHUNK_CHARACTERS,
  punctuationBoundaries: DEFAULT_PUNCTUATION_BOUNDARIES,
};

export class Chunker {
  private buffer = "";
  /** Longest mark first, so `||` is never read as `|`. */
  private readonly marks: readonly string[];

  constructor(private readonly options: ChunkingOptions = DEFAULT_CHUNKING) {
    this.marks = [...new Set(options.punctuationBoundaries)].sort((a, b) => b.length - a.length);
  }

  /** Adds a delta and returns every chunk it completed, in order. Chunks are the model's own text. */
  push(delta: string): string[] {
    this.buffer += delta;
    return this.drain(false);
  }

  /** Returns whatever remains once the reply has ended. */
  flush(): string[] {
    return this.drain(true);
  }

  private drain(final: boolean): string[] {
    const chunks: string[] = [];
    const emit = (text: string) => {
      const trimmed = text.trim();
      if (trimmed) chunks.push(trimmed);
    };
    for (;;) {
      const cut = this.options.enabled ? this.nextChunkedCut(final) : this.nextCapCut();
      if (cut === null) break;
      emit(this.buffer.slice(0, cut.end));
      this.buffer = this.buffer.slice(cut.resume);
    }
    if (final) {
      emit(this.buffer);
      this.buffer = "";
    }
    return chunks;
  }

  /** Chunking disabled: one chunk per reply, cut only at the hard cap. Flush tags stay text. */
  private nextCapCut(): { end: number; resume: number } | null {
    return this.buffer.length > MAX_CHUNK_CHARACTERS ? this.capCut(this.buffer) : null;
  }

  private nextChunkedCut(final: boolean): { end: number; resume: number } | null {
    const tag = FLUSH_TAG.exec(this.buffer);
    // The part of the buffer that is certainly not inside a flush tag.
    let region = tag ? this.buffer.slice(0, tag.index) : this.buffer;
    if (!tag && !final) {
      const lastOpen = region.lastIndexOf("<");
      if (lastOpen >= 0 && region.length - lastOpen <= MAX_FLUSH_TAG_LENGTH && FLUSH_PREFIX.test(region.slice(lastOpen))) {
        region = region.slice(0, lastOpen);
      }
    }

    // Bounded only by a real tag or the end of the reply. Held text is NOT a bound: a held `<` may
    // turn out to be ordinary text, and a mark directly before it is then not a boundary at all.
    const boundary = this.firstBoundary(region, final || tag !== null);
    if (boundary !== null) return { end: boundary, resume: boundary };

    // A flush tag is a forced boundary: it ignores `minCharacters`, and the tag itself is dropped.
    if (tag) {
      if (region.length > MAX_CHUNK_CHARACTERS) return this.capCut(region);
      return { end: tag.index, resume: tag.index + tag[0].length };
    }
    if (region.length > MAX_CHUNK_CHARACTERS) return this.capCut(region);
    return null;
  }

  /**
   * The end of the first boundary that closes a chunk of at least `minCharacters`, or null.
   *
   * `regionIsBounded` says the region is followed by a flush tag or the end of the reply, so a mark
   * in its last position is known not to be continued by more text.
   */
  private firstBoundary(region: string, regionIsBounded: boolean): number | null {
    for (let index = 0; index < region.length; index += 1) {
      let end: number | null = null;
      if (region[index] === "\n") {
        end = index + 1;
      } else {
        const mark = this.marks.find((candidate) => region.startsWith(candidate, index));
        if (mark) {
          const after = index + mark.length;
          if (SPACELESS_MARKS.has(mark)) {
            end = after;
          } else if (after < region.length) {
            if (/\s/.test(region[after]!)) end = after;
          } else if (regionIsBounded) {
            end = after;
          }
          // A multi-character mark consumed its characters; skip them.
          if (end === null) index = after - 1;
        }
      }
      if (end !== null && region.slice(0, end).trim().length >= this.options.minCharacters) {
        // Take the whitespace after the boundary with the chunk, so the next one starts on text.
        let resume = end;
        while (resume < region.length && /\s/.test(region[resume]!) ) resume += 1;
        return resume;
      }
    }
    return null;
  }

  /** Cuts at the last whitespace inside the cap, or hard at the cap when there is none. */
  private capCut(text: string): { end: number; resume: number } {
    const window = text.slice(0, MAX_CHUNK_CHARACTERS);
    const space = Math.max(window.lastIndexOf(" "), window.lastIndexOf("\n"));
    const end = space > 0 ? space + 1 : MAX_CHUNK_CHARACTERS;
    return { end, resume: end };
  }
}
