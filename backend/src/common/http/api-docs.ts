import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { SwaggerModule } from "@nestjs/swagger";
import type { AppEnv } from "../../config/env.js";
import { PHASE1_OPENAPI } from "../../openapi/phase1-openapi.js";

/** Where the interactive reference and the raw document are served when enabled. */
export const API_DOCS_UI_PATH = "docs";
export const API_DOCS_JSON_PATH = "/openapi.json";

/**
 * Production readiness R13 (owner decision, 16 September 2026): Swagger UI and the OpenAPI document are
 * served in development and test, and are OFF in production unless `API_DOCS_ENABLED=true` says otherwise.
 *
 * Off means the routes are never registered, so both answer 404 exactly like any unknown path, rather than
 * a 401 or 403 that would confirm they exist. An explicit `false` turns them off anywhere, so a staging
 * environment can mirror production.
 */
export function apiDocsEnabled(config: Pick<AppEnv, "NODE_ENV" | "API_DOCS_ENABLED">): boolean {
  return config.API_DOCS_ENABLED ?? config.NODE_ENV !== "production";
}

export function configureApiDocs(
  app: NestFastifyApplication,
  config: Pick<AppEnv, "NODE_ENV" | "API_DOCS_ENABLED">,
): boolean {
  if (!apiDocsEnabled(config)) return false;
  SwaggerModule.setup(API_DOCS_UI_PATH, app, PHASE1_OPENAPI, {
    jsonDocumentUrl: API_DOCS_JSON_PATH,
    swaggerOptions: { persistAuthorization: false },
  });
  return true;
}
