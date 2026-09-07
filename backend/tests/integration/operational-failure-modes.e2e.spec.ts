import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Database } from "../../src/common/db/database.js";
import { RedisService } from "../../src/common/redis/redis.service.js";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";

/**
 * Release Gate R2-F — what the process does when a dependency is gone.
 *
 * The rule these pin: an unavailable dependency must make the process NOT READY, never dead and
 * never quietly serving. R1 showed the failure mode from the other direction -- a process that
 * reported ready while it could not actually serve -- and the same separation applies here.
 * Liveness answers "is this process running", readiness answers "should it receive traffic", and
 * conflating them turns a recoverable outage into a restart loop that cannot fix it.
 *
 * Failures are injected by making the dependency's own healthcheck reject, rather than by tearing
 * down a container. That keeps the test deterministic and, more importantly, exercises the
 * decision the endpoint makes rather than the failure mode of the test harness.
 */

describe.sequential("operational failure modes", () => {
  let app: NestFastifyApplication;
  let database: Database;
  let redis: RedisService;
  const restore: Array<() => void> = [];

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    database = app.get(Database);
    redis = app.get(RedisService);
  }, 180_000);

  afterEach(() => {
    while (restore.length > 0) restore.pop()!();
  });

  afterAll(async () => { await app?.close(); });

  function inject(options: Parameters<NestFastifyApplication["inject"]>[0]) {
    return app.getHttpAdapter().getInstance().inject(options as any);
  }

  /** Make one dependency's healthcheck reject, and undo it after the test. */
  function breaks(target: { healthcheck: () => Promise<unknown> }, reason: string) {
    const original = target.healthcheck.bind(target);
    target.healthcheck = () => Promise.reject(new Error(reason));
    restore.push(() => { target.healthcheck = original; });
  }

  it("is ready while every dependency answers", async () => {
    // The control. Without it, a test that breaks something and sees 503 proves nothing -- the
    // endpoint might refuse unconditionally.
    const response = await inject({ method: "GET", url: "/readyz" });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).checks).toEqual({
      postgres: "ok", redis: "ok", schema: "compatible",
    });
  });

  it("refuses readiness when PostgreSQL is unavailable", async () => {
    breaks(database, "connection terminated unexpectedly");
    // 503 specifically: a dependency outage is Service Unavailable, not an internal fault.
    // The distinction drives alerting -- a 500 says "this build is broken", a 503 says "wait".
    expect((await inject({ method: "GET", url: "/readyz" })).statusCode).toBe(503);
  });

  it("stays alive when PostgreSQL is unavailable", async () => {
    // A database outage is not a reason to kill the process. It will serve again the moment the
    // database returns, and restarting it in the meantime only adds cold starts to an incident.
    breaks(database, "connection terminated unexpectedly");
    expect((await inject({ method: "GET", url: "/livez" })).statusCode).toBe(200);
  });

  it("refuses readiness when Redis is unavailable", async () => {
    breaks(redis, "redis connection refused");
    const response = await inject({ method: "GET", url: "/readyz" });
    expect(response.statusCode).toBe(503);
    expect(JSON.parse(response.body).checks).toMatchObject({ postgres: "ok", redis: "unavailable" });
  });

  it("stays alive when Redis is unavailable", async () => {
    breaks(redis, "redis connection refused");
    expect((await inject({ method: "GET", url: "/livez" })).statusCode).toBe(200);
  });

  it("recovers readiness on its own once the dependency returns", async () => {
    // Readiness is evaluated per request, not latched at startup, so an orchestrator resumes
    // traffic without a restart. Proven by observing both states through one process.
    breaks(database, "connection terminated unexpectedly");
    expect((await inject({ method: "GET", url: "/readyz" })).statusCode).toBe(503);
    restore.pop()!();
    expect((await inject({ method: "GET", url: "/readyz" })).statusCode).toBe(200);
  });

  it("never leaks connection details through a dependency failure", async () => {
    // The probe is unauthenticated, and a driver error message is a natural place for a host,
    // port or credential to escape.
    breaks(database, "password authentication failed for user \"acalys\" at postgres://acalys:hunter2@db:5432");
    const body = (await inject({ method: "GET", url: "/readyz" })).body;
    for (const marker of ["postgres://", "hunter2", "password", "5432"]) {
      expect(body.toLowerCase()).not.toContain(marker.toLowerCase());
    }
  });
});
