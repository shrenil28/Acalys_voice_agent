import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { Redis } from "ioredis";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  EDGE_RATE_LIMIT_NAMESPACE,
  EDGE_RATE_LIMIT_WINDOW_MS,
  edgeRateLimitOptions,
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

  it("keeps carrier webhooks in their own per-provider bucket, still capped per source", async () => {
    const namespace = `${EDGE_RATE_LIMIT_NAMESPACE}integration:${randomUUID()}:`;
    const app = Fastify({ logger: false });
    await app.register(rateLimit, {
      ...edgeRateLimitOptions({ redis, limits: { edge: 2, carrier: 3 }, clientIp: () => "203.0.113.10" }),
      nameSpace: namespace,
    } as never);
    app.get("/dashboard/v1/x", async () => ({ ok: true }));
    app.post("/carrier/twilio/sms/:id", async () => ({ ok: true }));
    app.post("/carrier/vonage/events/:id", async () => ({ ok: true }));
    await app.ready();
    const status = async (method: "GET" | "POST", url: string) => (await app.inject({ method, url })).statusCode;
    try {
      // The dashboard bucket is spent ...
      expect(await status("GET", "/dashboard/v1/x")).toBe(200);
      expect(await status("GET", "/dashboard/v1/x")).toBe(200);
      expect(await status("GET", "/dashboard/v1/x")).toBe(429);
      // ... and Twilio's webhooks from the same address still arrive, up to their own cap.
      expect(await status("POST", "/carrier/twilio/sms/pn_1")).toBe(200);
      expect(await status("POST", "/carrier/twilio/sms/pn_2")).toBe(200);
      expect(await status("POST", "/carrier/twilio/sms/pn_3")).toBe(200);
      expect(await status("POST", "/carrier/twilio/sms/pn_4")).toBe(429);
      // Another carrier's bucket is its own.
      expect(await status("POST", "/carrier/vonage/events/app_1")).toBe(200);
    } finally {
      const keys = await redis.keys(`${namespace}*`);
      if (keys.length > 0) await redis.del(...keys);
      await app.close();
    }
  });
});
