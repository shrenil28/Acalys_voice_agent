import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../src/config/env.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";
import { TelephonyMaintenanceConsumer } from "../../src/modules/telephony/telephony-maintenance.consumer.js";

/*
 * Production readiness R8: the telephony and files workers answer readiness from what their consumer has
 * actually been doing. A tick that throws counts; a tick that completes resets the count; a stopped consumer
 * is never ready. The workers turn three failures in a row into "not ready".
 */

type Consumer = {
  start(workerId: string): void;
  stop(): void;
  healthSnapshot(): { stopped: boolean; consecutiveFailures: number };
  runOnce(workerId: string): Promise<void>;
};

const consumers: Array<[string, () => Consumer, () => number]> = [
  ["telephony", () => new TelephonyMaintenanceConsumer(
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
  ), () => env().TELEPHONY_WORKER_POLL_INTERVAL_MS],
  ["files", () => new FileIngestionConsumer({} as never, {} as never), () => env().FILE_INGESTION_POLL_INTERVAL_MS],
];

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe.each(consumers)("the %s consumer's health snapshot", (_name, build, pollInterval) => {
  it("starts stopped, and reports running with no failures once started", () => {
    const consumer = build();
    expect(consumer.healthSnapshot()).toEqual({ stopped: true, consecutiveFailures: 0 });
    vi.spyOn(consumer, "runOnce").mockResolvedValue(undefined);
    consumer.start("worker-1");
    expect(consumer.healthSnapshot()).toEqual({ stopped: false, consecutiveFailures: 0 });
    consumer.stop();
  });

  it("counts ticks that throw, and resets when a tick completes", async () => {
    const consumer = build();
    const runOnce = vi.spyOn(consumer, "runOnce")
      .mockRejectedValueOnce(new Error("database unavailable"))
      .mockRejectedValueOnce(new Error("database unavailable"))
      .mockResolvedValue(undefined);
    consumer.start("worker-1");

    await vi.advanceTimersByTimeAsync(0);
    expect(consumer.healthSnapshot().consecutiveFailures).toBe(1);
    await vi.advanceTimersByTimeAsync(pollInterval());
    expect(consumer.healthSnapshot().consecutiveFailures).toBe(2);
    await vi.advanceTimersByTimeAsync(pollInterval());
    expect(consumer.healthSnapshot().consecutiveFailures).toBe(0);
    expect(runOnce).toHaveBeenCalledTimes(3);
    consumer.stop();
  });

  it("reports stopped the moment it stops, and clears the count on a fresh start", async () => {
    const consumer = build();
    vi.spyOn(consumer, "runOnce").mockRejectedValue(new Error("down"));
    consumer.start("worker-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(consumer.healthSnapshot().consecutiveFailures).toBe(1);

    consumer.stop();
    expect(consumer.healthSnapshot().stopped).toBe(true);
    consumer.start("worker-1");
    expect(consumer.healthSnapshot()).toEqual({ stopped: false, consecutiveFailures: 0 });
    consumer.stop();
  });
});
