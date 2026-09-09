import { describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import { TelephonyWorkerModule } from "../../src/telephony-worker.module.js";

/**
 * The telephony worker's container, built the way the worker process builds it.
 *
 * This is a regression test for a failure mode the files worker already hit once: a worker
 * module that transitively imports the API's runtime container pulls in `AuthModule`, which
 * needs Redis and the session machinery. The symptom is not a compile error -- it is a worker
 * that will not boot in production, on a deployment where the API's dependencies were never
 * meant to be present.
 *
 * `TelephonyModule` therefore provides `LiveKitProjectResolver` itself rather than importing
 * `RuntimeModule`, and this test is what stops that being quietly undone.
 */
describe("the telephony worker container", () => {
  it("builds without the API's session or Redis machinery", async () => {
    const context = await NestFactory.createApplicationContext(TelephonyWorkerModule, {
      abortOnError: false,
      logger: false,
    });
    expect(context).toBeTruthy();
    await context.close();
  }, 60_000);
});
