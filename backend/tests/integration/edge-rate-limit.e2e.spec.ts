import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { Redis } from "ioredis";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  EDGE_RATE_LIMIT_NAMESPACE,
  EDGE_RATE_LIMIT_WINDOW_MS,
  edgeRateLimitResponse,
} from "../../src/common/security/rate-limit.js";

describe.sequential("edge rate limiter with real Redis", () => {
  const redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", {
    connectTimeout: 500,
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
  });

  afterAll(async () => {
    if (redis.status !== "end") await redis.quit();
  });

  it("stores an actual one-minute PTTL and returns 429 after the isolated bucket is exhausted", async () => {
    const namespace = `${EDGE_RATE_LIMIT_NAMESPACE}integration:${randomUUID()}:`;
    const app = Fastify({ logger: false });

    await app.register(rateLimit, {
      global: true,
      redis,
      skipOnError: false,
      max: 2,
      timeWindow: EDGE_RATE_LIMIT_WINDOW_MS,
      nameSpace: namespace,
      keyGenerator: () => "client",
      errorResponseBuilder: (_request, context) => edgeRateLimitResponse(context.ttl),
    });
    app.get("/limited", async () => ({ ok: true }));
    await app.ready();

    try {
      expect((await app.inject({ method: "GET", url: "/limited" })).statusCode).toBe(200);

      const keys = await redis.keys(`${namespace}*`);
      expect(keys).toHaveLength(1);
      const pttl = await redis.pttl(keys[0]!);
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(EDGE_RATE_LIMIT_WINDOW_MS);

      expect((await app.inject({ method: "GET", url: "/limited" })).statusCode).toBe(200);
      const blocked = await app.inject({ method: "GET", url: "/limited" });
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
      expect(Number(blocked.headers["retry-after"])).toBeLessThanOrEqual(60);
    } finally {
      const keys = await redis.keys(`${namespace}*`);
      if (keys.length > 0) await redis.del(...keys);
      await app.close();
    }
  });
});
