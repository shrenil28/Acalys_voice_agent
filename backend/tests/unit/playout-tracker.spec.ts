import { describe, expect, it } from "vitest";
import { PlayoutTracker, type PlayoutQueue } from "../../src/modules/runtime/adapters/playout-tracker.js";

/** A queue whose pending playout wait resolves when the test drains it -- or, like LiveKit's, when it is cleared. */
function scriptedQueue(): PlayoutQueue & { drain(): void; clears: number } {
  let resolvePending: (() => void) | null = null;
  const queue = {
    clears: 0,
    waitForPlayout: () => new Promise<void>((resolve) => { resolvePending = resolve; }),
    clearQueue: () => {
      queue.clears += 1;
      resolvePending?.();
      resolvePending = null;
    },
    drain: () => {
      resolvePending?.();
      resolvePending = null;
    },
  };
  return queue;
}

const tick = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

describe("playout confirmation", () => {
  it("reports played when the queue drains with nothing in between", async () => {
    const queue = scriptedQueue();
    const tracker = new PlayoutTracker(queue);
    const outcome = tracker.awaitPlayout(new AbortController().signal);
    await tick();
    queue.drain();
    await expect(outcome).resolves.toBe("played");
  });

  it("reports cleared when a barge-in clears the queue, although that also resolves the wait", async () => {
    // The whole reason the tracker exists: LiveKit resolves a pending playout wait on clear.
    const queue = scriptedQueue();
    const tracker = new PlayoutTracker(queue);
    const outcome = tracker.awaitPlayout(new AbortController().signal);
    await tick();
    tracker.clear();
    await expect(outcome).resolves.toBe("cleared");
    expect(queue.clears).toBe(1);
  });

  it("reports cleared when the turn is aborted before the queue drains", async () => {
    const queue = scriptedQueue();
    const tracker = new PlayoutTracker(queue);
    const controller = new AbortController();
    const outcome = tracker.awaitPlayout(controller.signal);
    await tick();
    controller.abort();
    await expect(outcome).resolves.toBe("cleared");
  });

  it("reports cleared at once for a signal that has already fired", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(new PlayoutTracker(scriptedQueue()).awaitPlayout(controller.signal)).resolves.toBe("cleared");
  });

  it("confirms a later wait normally after an earlier clear", async () => {
    // A clear belongs to the utterance it discarded; it must not poison the next one.
    const queue = scriptedQueue();
    const tracker = new PlayoutTracker(queue);
    const first = tracker.awaitPlayout(new AbortController().signal);
    await tick();
    tracker.clear();
    await expect(first).resolves.toBe("cleared");
    const second = tracker.awaitPlayout(new AbortController().signal);
    await tick();
    queue.drain();
    await expect(second).resolves.toBe("played");
  });
});
