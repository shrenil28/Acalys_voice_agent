import "reflect-metadata";
import { randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { AppModule } from "./app.module.js";
import { ApiExceptionFilter } from "./common/errors/api-exception.filter.js";
import { configureApiDocs } from "./common/http/api-docs.js";
import { installCrashOnlyHandlers } from "./common/process/crash-only.js";
import { CallDispatchOrchestratorService } from "./modules/calls/call-dispatch-orchestrator.service.js";
import { TrunkFirstAdmissionService } from "./modules/calls/inbound/trunk-first-admission.service.js";
import { EmailOutboxPublisherService } from "./modules/email/email-outbox-publisher.service.js";
import { OutboxPublisherService } from "./modules/webhooks/outbox-publisher.service.js";
import { RedisService } from "./common/redis/redis.service.js";
import { env } from "./config/env.js";
import { configureCampaignCreateBodyLimit } from "./modules/campaigns/campaign-create-body.js";
import { configureFileUploadBodyParser } from "./modules/files/file-upload-body.js";
import { configureCarrierWebhookBodyParser } from "./modules/calls/inbound/carrier-webhook-body.js";
import {
  EDGE_RATE_LIMIT_NAMESPACE,
  EDGE_RATE_LIMIT_WINDOW_MS,
  edgeRateLimitIdentity,
  edgeRateLimitResponse,
} from "./common/security/rate-limit.js";
import { securityClientIp } from "./common/security/trusted-client-ip.js";
import { trustProxyOption } from "./common/security/trusted-proxies.js";

function requestId(headers: Record<string, string | string[] | undefined>): string {
  const incoming = headers["x-request-id"];
  const candidate = Array.isArray(incoming) ? incoming[0] : incoming;
  if (candidate && /^[A-Za-z0-9._:-]{1,128}$/.test(candidate)) return candidate;
  return `req_${randomUUID()}`;
}

async function bootstrap(): Promise<void> {
  const config = env();
  const adapter = new FastifyAdapter({
    // Never use Fastify's blanket trustProxy=true. Only the named proxy addresses may set
    // X-Forwarded-*, so the connecting socket itself is checked; a hop count cannot do that and
    // fastify now ignores one (GHSA-3m5p-2c4r-xxw2).
    trustProxy: trustProxyOption(config.TRUST_PROXY_ADDRESSES),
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

  configureFileUploadBodyParser(app.getHttpAdapter().getInstance() as never);
  configureCarrierWebhookBodyParser(app);
  configureCampaignCreateBodyLimit(app.getHttpAdapter().getInstance() as never);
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
    max: config.EDGE_RATE_LIMIT_MAX,
    // Keep this numeric so the Redis PX TTL is an explicit invariant rather than depending on
    // a human-duration parser. The versioned namespace also prevents stale keys from a previous
    // limiter contract from contaminating a new deployment.
    timeWindow: EDGE_RATE_LIMIT_WINDOW_MS,
    nameSpace: EDGE_RATE_LIMIT_NAMESPACE,
    keyGenerator: (request: any) => edgeRateLimitIdentity(securityClientIp(request)),
    errorResponseBuilder: (_request: any, context: any) => edgeRateLimitResponse(context.ttl),
  });

  app.useGlobalFilters(new ApiExceptionFilter());
  app.enableShutdownHooks();

  app.getHttpAdapter().getInstance().addHook("onSend", async (request, reply, payload) => {
    reply.header("x-request-id", request.id);
    reply.header("cache-control", "no-store");
    return payload;
  });

  configureApiDocs(app, config);

  await app.listen({ port: config.PORT, host: config.HOST });

  if (config.DISPATCH_ORCHESTRATOR_ENABLED) {
    const orchestrator = app.get(CallDispatchOrchestratorService);
    orchestrator.start(`orchestrator-${randomUUID()}`);
  }
  if (config.TRUNK_FIRST_ADMISSION_ENABLED) {
    app.get(TrunkFirstAdmissionService).start();
  }
  if (config.OUTBOX_PUBLISHER_ENABLED) {
    const publisher = app.get(OutboxPublisherService);
    publisher.start(`outbox-${randomUUID()}`);
  }
  if (config.EMAIL_OUTBOX_PUBLISHER_ENABLED) {
    // Production readiness R3: one process in a deployment delivers the transactional email queue.
    const emails = app.get(EmailOutboxPublisherService);
    emails.start(`email-${randomUUID()}`);
  }

  Logger.log(`Acalys API listening on ${config.HOST}:${config.PORT}`, "Bootstrap");
}

// Crash-only (production readiness R12): installed before anything can fail, so a failed boot and any later
// unhandled rejection or uncaught exception end the same way -- one redacted line, then exit 1.
installCrashOnlyHandlers({ component: "api" });
await bootstrap();
