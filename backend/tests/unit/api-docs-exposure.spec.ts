import { readFileSync } from "node:fs";
import { Module } from "@nestjs/common";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { afterEach, describe, expect, it } from "vitest";
import { apiDocsEnabled, configureApiDocs } from "../../src/common/http/api-docs.js";

/**
 * Production readiness R13 (owner decision, 16 September 2026): Swagger UI and `/openapi.json` were served
 * unauthenticated in every environment. They stay on where developers need them and are off in production
 * unless explicitly enabled -- and "off" must be indistinguishable from a path that never existed.
 */

@Module({})
class EmptyModule {}

let app: NestFastifyApplication | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function serve(config: Parameters<typeof configureApiDocs>[1]) {
  const moduleRef = await Test.createTestingModule({ imports: [EmptyModule] }).compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ logger: false }), { logger: false });
  const registered = configureApiDocs(app, config);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const get = async (url: string) => {
    const response = await app!.inject({ method: "GET", url });
    return { status: response.statusCode, type: String(response.headers["content-type"] ?? "") };
  };
  return {
    registered,
    ui: await get("/docs"),
    document: await get("/openapi.json"),
    unknown: await get("/definitely-not-a-route"),
  };
}

describe("which environments serve the API reference", () => {
  it("serves it by default in development and test", () => {
    expect(apiDocsEnabled({ NODE_ENV: "development", API_DOCS_ENABLED: undefined })).toBe(true);
    expect(apiDocsEnabled({ NODE_ENV: "test", API_DOCS_ENABLED: undefined })).toBe(true);
  });

  it("does not serve it by default in production", () => {
    expect(apiDocsEnabled({ NODE_ENV: "production", API_DOCS_ENABLED: undefined })).toBe(false);
  });

  it("lets an explicit setting win in either direction, in any environment", () => {
    expect(apiDocsEnabled({ NODE_ENV: "production", API_DOCS_ENABLED: true })).toBe(true);
    expect(apiDocsEnabled({ NODE_ENV: "development", API_DOCS_ENABLED: false })).toBe(false);
  });
});

describe("the routes an application actually registers", () => {
  it("answers production requests for the reference exactly like an unknown path", async () => {
    const served = await serve({ NODE_ENV: "production", API_DOCS_ENABLED: undefined });
    expect(served.registered).toBe(false);
    expect(served.unknown.status).toBe(404);
    expect(served.ui.status).toBe(404);
    expect(served.document.status).toBe(404);
  });

  it("serves the UI and the OpenAPI document where enabled", async () => {
    const served = await serve({ NODE_ENV: "development", API_DOCS_ENABLED: undefined });
    expect(served.registered).toBe(true);
    expect(served.ui.status).toBe(200);
    expect(served.ui.type).toContain("text/html");
    expect(served.document.status).toBe(200);
    expect(served.document.type).toContain("application/json");
  });
});

describe("the API process", () => {
  /*
   * `main.ts` boots the real server at import time, so it cannot be imported here. What can regress there is
   * the wiring: a direct `SwaggerModule.setup` added back, or the gate call dropped. Both are checked on its
   * source, which is the only place the API process mounts documentation.
   */
  const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");

  it("mounts documentation only through the environment gate", () => {
    expect(main).toMatch(/configureApiDocs\(app, config\)/);
    expect(main).not.toMatch(/SwaggerModule/);
  });
});
