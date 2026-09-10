import "reflect-metadata";
import cookie from "@fastify/cookie";
import { NestFactory } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { AppModule } from "../../src/app.module.js";
import { ApiExceptionFilter } from "../../src/common/errors/api-exception.filter.js";
import { runMigrations } from "../../src/bin/migrate.js";
import { configureCampaignCreateBodyLimit } from "../../src/modules/campaigns/campaign-create-body.js";
import { configureFileUploadBodyParser } from "../../src/modules/files/file-upload-body.js";

export async function recreateTestDatabase(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  const sql = postgres(url, { max: 1, prepare: false });
  try {
    // One statement, one implicit transaction. As two round trips, a run killed between
    // them (Ctrl+C, a timeout, an agent teardown) left the database with no `public`
    // schema at all, and every later run then failed on DROP with "schema public does not
    // exist" -- a wedged fixture that reads like a product bug. IF EXISTS makes the reset
    // self-healing from that state; the transaction stops it being reachable again.
    await sql.unsafe("BEGIN; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; COMMIT;");
  } finally {
    await sql.end({ timeout: 2 });
  }
  await runMigrations(url);
}

export async function createIntegrationApp(): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({ logger: false, bodyLimit: 1024 * 1024 });
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter, { logger: false });
  // Registered exactly as production does, from the same helper: an upload limit that
  // differed between the tests and the server would make the tests prove nothing.
  configureFileUploadBodyParser(app.getHttpAdapter().getInstance() as never);
  configureCampaignCreateBodyLimit(app.getHttpAdapter().getInstance() as never);
  await app.register(cookie as any);
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

export function sessionCookie(setCookie: string | string[] | undefined): string {
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (!raw) throw new Error("Response did not set a session cookie");
  return raw.split(";", 1)[0]!;
}

/**
 * An integration app with specific providers replaced.
 *
 * Built for the Campaign worker, whose pre-dial step makes a blocking HTTPS request to a
 * customer's server. That destination cannot be faked with a local server, because the SSRF
 * guard correctly refuses localhost -- so proving "eligible false skips the contact" needs the
 * CLIENT swapped, not the network.
 *
 * Everything else is wired exactly as `createIntegrationApp` wires it, from the same AppModule
 * and the same body parser and exception filter, so a test that overrides one seam is still
 * exercising the real application around it.
 */
export async function createIntegrationAppWith(
  overrides: Array<{ token: unknown; value: unknown }>,
): Promise<NestFastifyApplication> {
  let builder = Test.createTestingModule({ imports: [AppModule] });
  for (const override of overrides) {
    builder = builder.overrideProvider(override.token as never).useValue(override.value);
  }
  const moduleRef = await builder.compile();
  const adapter = new FastifyAdapter({ logger: false, bodyLimit: 1024 * 1024 });
  const app = moduleRef.createNestApplication<NestFastifyApplication>(adapter, { logger: false });
  configureFileUploadBodyParser(app.getHttpAdapter().getInstance() as never);
  configureCampaignCreateBodyLimit(app.getHttpAdapter().getInstance() as never);
  await app.register(cookie as any);
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}
