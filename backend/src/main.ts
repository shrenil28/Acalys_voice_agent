import "reflect-metadata";
import { randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { SwaggerModule } from "@nestjs/swagger";
import { AppModule } from "./app.module.js";
import { ApiExceptionFilter } from "./common/errors/api-exception.filter.js";
import { RedisService } from "./common/redis/redis.service.js";
import { env } from "./config/env.js";
import { edgeRateLimitIdentity } from "./common/security/rate-limit.js";
import { securityClientIp } from "./common/security/trusted-client-ip.js";
import { PHASE1_OPENAPI } from "./openapi/phase1-openapi.js";

function requestId(headers: Record<string, string | string[] | undefined>): string {
  const incoming = headers["x-request-id"];
  const candidate = Array.isArray(incoming) ? incoming[0] : incoming;
  if (candidate && /^[A-Za-z0-9._:-]{1,128}$/.test(candidate)) return candidate;
  return `req_${randomUUID()}`;
}

async function bootstrap(): Promise<void> {
  const config = env();
  const adapter = new FastifyAdapter({
    // Never use Fastify's blanket trustProxy=true in production. Trust only the explicitly
    // configured number of nearest infrastructure hops so arbitrary X-Forwarded-For values
    // supplied by direct clients cannot become the socket identity.
    trustProxy: config.TRUST_PROXY_HOPS === 0 ? false : config.TRUST_PROXY_HOPS,
    bodyLimit: 1_048_576,
    requestIdHeader: false,
    genReqId: (raw: any) => requestId(raw.headers as Record<string, string | string[] | undefined>),
    logger: {
      level: config.LOG_LEVEL,
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          "res.headers.set-cookie",
          "body.password",
          "body.clientSecret",
          "body.serverUrlSecret",
        ],
        censor: "[REDACTED]",
      },
    },
  });
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter, { bufferLogs: true });
  const redis = app.get(RedisService);
  // Rate limiting is a security control: startup fails closed if the shared Redis store is unavailable.
  await redis.healthcheck();

  await app.register(cookie as any);
  await app.register(helmet as any, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  });
  await app.register(cors as any, {
    origin: [config.DASHBOARD_ORIGIN],
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "If-Match", "Idempotency-Key", "X-Request-Id"],
    exposedHeaders: ["ETag", "Location", "X-Next-Cursor", "X-Has-More", "X-Total-Count", "X-Request-Id"],
    maxAge: 86_400,
  });
  await app.register(rateLimit as any, {
    global: true,
    redis: redis.client,
    skipOnError: false,
    max: 300,
    timeWindow: "1 minute",
    keyGenerator: (request: any) => edgeRateLimitIdentity(securityClientIp(request)),
    errorResponseBuilder: (request: any, context: any) => ({
      error: {
        code: "RATE_LIMITED",
        message: "Too many requests.",
        requestId: request.id,
        retryable: true,
        details: { retryAfterSeconds: Math.max(1, Math.ceil(context.ttl / 1_000)) },
      },
    }),
  });

  app.useGlobalFilters(new ApiExceptionFilter());
  app.enableShutdownHooks();

  app.getHttpAdapter().getInstance().addHook("onSend", async (request, reply, payload) => {
    reply.header("x-request-id", request.id);
    reply.header("cache-control", "no-store");
    return payload;
  });

  SwaggerModule.setup("docs", app, PHASE1_OPENAPI, {
    jsonDocumentUrl: "/openapi.json",
    swaggerOptions: { persistAuthorization: false },
  });

  await app.listen({ port: config.PORT, host: config.HOST });
  Logger.log(`Acalys API listening on ${config.HOST}:${config.PORT}`, "Bootstrap");
}

await bootstrap();
