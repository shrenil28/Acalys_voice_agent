import type { RuntimeAudioFrame } from "../runtime-adapters.js";

/**
 * How many chunks beyond the one playing may be synthesized ahead of playback.
 *
 * The bound on synthesis a barge-in or a discarded speculative reply can waste. Two keeps the
 * silence between chunks at playout speed rather than at provider time-to-first-byte, without
 * paying for a whole long reply the caller may interrupt after one sentence.
 */
export const SPECULATIVE_SYNTHESIS_LOOKAHEAD = 2;

/** One synthesis of one chunk, in one voice. A retry or a fallback is a new attempt. */
export type SynthesisAttempt<M> = {
  readonly voiceIndex: number;
  readonly frames: RuntimeAudioFrame[];
  readonly meta: M | undefined;
  readonly done: boolean;
  readonly failed: boolean;
};

export type SynthesisEntry = {
  readonly index: number;
  /** The model's own text for this chunk: what history commits once heard. */
  readonly segment: string;
  /** Its rendering for the voice; empty means nothing is spoken for it. */
  readonly speakable: string;
};

type MutableAttempt<M> = {
  voiceIndex: number;
  controller: AbortController;
  frames: RuntimeAudioFrame[];
  meta: M | undefined;
  done: boolean;
  failed: boolean;
  error: unknown;
};

type Entry<M> = SynthesisEntry & { attempt: MutableAttempt<M> | null };

export type SpeculativeSynthesisOptions<M> = {
  lookahead: number;
  /** The reply's signal. Aborting it stops every attempt and every wait. */
  signal: AbortSignal;
  /** The voice a newly started attempt uses: the reply's current place in its voice plan. */
  voiceIndex: () => number;
  speakable: (segment: string) => string;
  /**
   * Starts one attempt. `frames` is consumed into the buffer; `meta` travels with the attempt
   * (a cache identity, whether it was a hit). Any throw -- here or while iterating -- fails the
   * attempt, and the consumer decides recovery when it reaches it.
   */
  synthesize: (
    speakable: string,
    voiceIndex: number,
    signal: AbortSignal,
  ) => Promise<{ frames: AsyncIterable<RuntimeAudioFrame>; meta: M }>;
};

/**
 * Speculative synthesis: decouples synthesizing a reply's chunks from playing them.
 *
 * The source is read eagerly, so the stream's end (and its Tool calls) is known as early as the
 * model produces it. Synthesis starts for the chunk about to play and up to `lookahead` chunks
 * after it, into per-attempt buffers that are NEVER published here. The consumer -- `respond()` --
 * takes entries in order, publishes an attempt's frames as they arrive, confirms playout and
 * commits; it alone decides retry and fallback, because only it knows whether anything of the
 * reply has been published.
 *
 * Nothing here is truth. A chunk synthesized and never consumed was never heard, and `close()`
 * drops it along with every in-flight attempt.
 */
export class SpeculativeSynthesis<M> {
  private readonly entries: Entry<M>[] = [];
  private cursor = 0;
  private sourceDone = false;
  private sourceFailed = false;
  private sourceError: unknown;
  private closed = false;
  private started = false;
  private waiters: Array<() => void> = [];

  constructor(
    private readonly source: AsyncIterable<string>,
    private readonly options: SpeculativeSynthesisOptions<M>,
  ) {
    options.signal.addEventListener("abort", this.onAbort, { once: true });
  }

  /** Begins reading the source. Synthesis starts as chunks arrive. */
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.pull();
  }

  /** The next chunk in order; null once the source has ended or the reply is over. Rethrows a source failure in order. */
  async next(): Promise<SynthesisEntry | null> {
    while (true) {
      if (this.closed || this.options.signal.aborted) return null;
      if (this.cursor < this.entries.length) {
        const entry = this.entries[this.cursor]!;
        this.cursor += 1;
        this.schedule();
        return entry;
      }
      if (this.sourceDone) {
        if (this.sourceFailed) throw this.sourceError;
        return null;
      }
      await this.changed();
    }
  }

  /**
   * The current attempt's frames, as they arrive: buffered ones at once, later ones as synthesized.
   * Throws the attempt's failure after any frames it produced. Ends early if the reply is aborted.
   */
  async *frames(entry: SynthesisEntry): AsyncIterable<RuntimeAudioFrame> {
    const owned = this.own(entry);
    if (!owned.attempt) this.begin(owned, this.options.voiceIndex());
    const attempt = owned.attempt!;
    let position = 0;
    while (true) {
      if (position < attempt.frames.length) {
        yield attempt.frames[position]!;
        position += 1;
        continue;
      }
      if (attempt.done) {
        if (attempt.failed) throw attempt.error;
        return;
      }
      if (this.closed || this.options.signal.aborted) return;
      await this.changed();
    }
  }

  attemptOf(entry: SynthesisEntry): SynthesisAttempt<M> | null {
    return this.own(entry).attempt;
  }

  /** A new attempt for this chunk in the given voice (a retry or a fallback); the old one is abandoned. */
  restart(entry: SynthesisEntry, voiceIndex: number): void {
    this.begin(this.own(entry), voiceIndex);
  }

  /**
   * After a fallback: every chunk after this one already synthesizing in another voice starts again
   * in the new one, so a reply never plays in two voices.
   */
  restartAfter(entry: SynthesisEntry, voiceIndex: number): void {
    for (const later of this.entries.slice(entry.index + 1)) {
      if (later.attempt && later.attempt.voiceIndex !== voiceIndex) this.begin(later, voiceIndex);
    }
  }

  /** Chunks whose synthesis started but that were never taken for playout. A count only. */
  discardedCount(): number {
    return this.entries.slice(this.cursor).filter((entry) => entry.attempt !== null).length;
  }

  /** Ends the reply's synthesis: aborts every attempt, stops reading, drops every buffer. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.options.signal.removeEventListener("abort", this.onAbort);
    for (const entry of this.entries) entry.attempt?.controller.abort();
    this.notify();
  }

  private readonly onAbort = (): void => {
    for (const entry of this.entries) entry.attempt?.controller.abort();
    this.notify();
  };

  private async pull(): Promise<void> {
    const iterator = this.source[Symbol.asyncIterator]();
    try {
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        if (this.closed) {
          await iterator.return?.();
          break;
        }
        const entry: Entry<M> = {
          index: this.entries.length,
          segment: next.value,
          speakable: this.options.speakable(next.value),
          attempt: null,
        };
        this.entries.push(entry);
        this.schedule();
        this.notify();
      }
    } catch (error) {
      this.sourceFailed = true;
      this.sourceError = error;
    } finally {
      this.sourceDone = true;
      this.notify();
    }
  }

  /** Starts synthesis for the chunk playing now and up to `lookahead` after it. */
  private schedule(): void {
    if (this.closed || this.options.signal.aborted) return;
    const base = Math.max(this.cursor - 1, 0);
    const limit = Math.min(base + this.options.lookahead + 1, this.entries.length);
    for (let index = base; index < limit; index += 1) {
      const entry = this.entries[index]!;
      if (!entry.attempt && entry.speakable) this.begin(entry, this.options.voiceIndex());
    }
  }

  private begin(entry: Entry<M>, voiceIndex: number): void {
    entry.attempt?.controller.abort();
    const controller = new AbortController();
    if (this.closed || this.options.signal.aborted) controller.abort();
    const attempt: MutableAttempt<M> = {
      voiceIndex, controller, frames: [], meta: undefined, done: false, failed: false, error: undefined,
    };
    entry.attempt = attempt;
    void (async () => {
      try {
        const produced = await this.options.synthesize(entry.speakable, voiceIndex, controller.signal);
        attempt.meta = produced.meta;
        for await (const frame of produced.frames) {
          if (controller.signal.aborted) break;
          attempt.frames.push(frame);
          this.notify();
        }
        if (!controller.signal.aborted && attempt.frames.length === 0) {
          throw new Error("Voice adapter completed without emitting audio.");
        }
      } catch (error) {
        attempt.failed = true;
        attempt.error = error;
      } finally {
        attempt.done = true;
        this.notify();
      }
    })();
  }

  private own(entry: SynthesisEntry): Entry<M> {
    const owned = this.entries[entry.index];
    if (owned !== entry) throw new Error("The synthesis entry does not belong to this reply.");
    return owned;
  }

  private changed(): Promise<void> {
    return new Promise((resolve) => { this.waiters.push(resolve); });
  }

  private notify(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }
}
