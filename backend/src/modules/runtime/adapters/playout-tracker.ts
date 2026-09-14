/** The part of an audio output queue playout confirmation needs. */
export type PlayoutQueue = {
  /** Resolves once queued audio has drained -- and also when the queue is cleared. */
  waitForPlayout(): Promise<void>;
  clearQueue(): void;
};

/**
 * Tells "the caller heard it" apart from "it was discarded".
 *
 * LiveKit's `waitForPlayout()` resolves when the queue drains, but clearing the queue resolves it
 * too, so on its own it cannot say whether audio played or was thrown away by a barge-in. Every
 * clear therefore advances an epoch first; a wait counts as played only if the epoch it started in
 * is still current when it resolves, and its signal never fired.
 */
export class PlayoutTracker {
  private epoch = 0;

  constructor(private readonly queue: PlayoutQueue) {}

  /** Discards queued audio. The epoch moves first, so a wait resolved by this clear cannot read as played. */
  clear(): void {
    this.epoch += 1;
    this.queue.clearQueue();
  }

  async awaitPlayout(signal: AbortSignal): Promise<"played" | "cleared"> {
    if (signal.aborted) return "cleared";
    const startedIn = this.epoch;
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<"aborted">((resolve) => {
      onAbort = () => resolve("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const outcome = await Promise.race([
        this.queue.waitForPlayout().then(() => "drained" as const),
        aborted,
      ]);
      return outcome === "drained" && this.epoch === startedIn && !signal.aborted ? "played" : "cleared";
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
