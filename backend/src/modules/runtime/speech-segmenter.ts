/**
 * Cuts a streamed model reply into speakable segments.
 *
 * A segment is the unit of truth for barge-in: it is synthesized, published, and confirmed played
 * as a whole, and only confirmed segments reach conversation history. So segmentation has to be
 * deterministic -- the same deltas, however they were chunked on the wire, always produce the same
 * segments -- or what history records would depend on network timing.
 *
 * Rules, applied to the text accumulated so far:
 * - a sentence ends at `.`, `!` or `?` (one or more) followed by whitespace, or at a newline;
 * - an end only closes a segment once the segment is at least `MIN_SEGMENT_CHARS` long, so "Dr."
 *   or "Hi." does not become an utterance of its own;
 * - a segment that reaches `MAX_SEGMENT_CHARS` without an end is cut at its last space (or hard, if
 *   there is none), so one run-on sentence never delays speech indefinitely.
 */
export const MIN_SEGMENT_CHARS = 20;
export const MAX_SEGMENT_CHARS = 400;

const SENTENCE_END = /[.!?]+\s|\n/g;

export class SpeechSegmenter {
  private buffer = "";

  /** Adds a delta and returns every segment it completed, in order. */
  push(delta: string): string[] {
    this.buffer += delta;
    return this.drain(false);
  }

  /** Returns whatever remains once the reply has ended. */
  flush(): string[] {
    return this.drain(true);
  }

  private drain(final: boolean): string[] {
    const segments: string[] = [];
    for (;;) {
      const cut = this.nextCut(final);
      if (cut === null) break;
      const segment = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut);
      if (segment) segments.push(segment);
    }
    if (final) {
      const rest = this.buffer.trim();
      this.buffer = "";
      if (rest) segments.push(rest);
    }
    return segments;
  }

  /** Where the next complete segment ends, or `null` when more text is needed. */
  private nextCut(final: boolean): number | null {
    SENTENCE_END.lastIndex = 0;
    for (let match = SENTENCE_END.exec(this.buffer); match; match = SENTENCE_END.exec(this.buffer)) {
      const end = match.index + match[0].length;
      if (this.buffer.slice(0, end).trim().length >= MIN_SEGMENT_CHARS) return end;
    }
    if (this.buffer.length >= MAX_SEGMENT_CHARS) {
      const window = this.buffer.slice(0, MAX_SEGMENT_CHARS);
      const space = window.lastIndexOf(" ");
      return space > 0 ? space + 1 : MAX_SEGMENT_CHARS;
    }
    // A final pass takes the remainder as a whole in `drain`, so nothing more is cut here.
    void final;
    return null;
  }
}
