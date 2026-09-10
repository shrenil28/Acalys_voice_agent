import "reflect-metadata";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { CampaignWorkerModule } from "../campaign-worker.module.js";
import { CampaignWorkerConsumer } from "../modules/campaigns/campaign-worker.consumer.js";
import { env } from "../config/env.js";

/**
 * The Campaign worker.
 *
 * What it exists to guarantee is that a Campaign Contact becomes exactly one ordinary Acalys
 * Call, only when it is actually eligible to dial, and that nothing is lost if this process
 * dies at any point in between.
 *
 * Safe to run several of. Every piece of work it does is claimed in SQL: campaigns and
 * contacts through `FOR UPDATE SKIP LOCKED`, capacity slots through a partial unique index,
 * lifecycle transitions through state-scoped updates that at most one writer can win. Nothing
 * here relies on there being exactly one instance, and nothing relies on this process's clock.
 */
export async function startCampaignWorker(): Promise<{ stop: () => Promise<void> }> {
  const logger = new Logger("CampaignWorker");
  const context = await NestFactory.createApplicationContext(CampaignWorkerModule, {
    logger: ["error", "warn", "log"],
  });

  const consumer = context.get(CampaignWorkerConsumer);
  // Identifies the holder of a capacity slot and a delivery lease. The pid distinguishes
  // several workers on one host, which is what makes a stuck slot attributable to a real
  // process rather than to "the campaign worker".
  const workerId = `campaign-${hostname()}-${process.pid}`.slice(0, 128);
  consumer.start(workerId);

  const config = env();
  logger.log({
    event: "campaign_worker_started",
    component: "campaign_worker",
    workerId,
    pollIntervalMs: config.CAMPAIGN_WORKER_POLL_INTERVAL_MS,
    maxCampaignsPerTick: config.CAMPAIGN_WORKER_MAX_CAMPAIGNS_PER_TICK,
  });

  const stop = async (): Promise<void> => {
    consumer.stop();
    await context.close();
  };
  return { stop };
}

// Only when executed directly, so importing this module from a test does not start a worker.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const started = await startCampaignWorker();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      // In-flight work is not cancelled: an unbound slot's lease expires and another worker
      // reclaims it, and every operation re-reads before it writes, so resuming mid-tick is
      // safe. A contact whose Call already committed is simply dispatched, which is correct.
      void started.stop().then(() => process.exit(0));
    });
  }
}
