import type { FastifyInstance } from "fastify";
import { env } from "../../config/env.js";

/**
 * Registers the raw-body parser the File content upload route needs.
 *
 * The application's global Fastify `bodyLimit` is 1 MiB and must stay there: it protects
 * every JSON route from an oversized body, and raising it globally to accommodate document
 * uploads would remove that protection everywhere to benefit one endpoint. A content-type
 * parser carries its own limit, so `application/octet-stream` -- which only the upload
 * route accepts -- gets the configured file ceiling and nothing else changes.
 *
 * Fastify enforces the limit while reading, so an oversized body is refused before it is
 * buffered rather than after.
 *
 * Called from both `main.ts` and the integration-test harness. Shared rather than
 * duplicated so the tests cannot accidentally exercise a different upload limit from
 * production.
 */
export function configureFileUploadBodyParser(instance: FastifyInstance): void {
  instance.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer", bodyLimit: env().FILE_MAX_UPLOAD_BYTES },
    (_request, body, done) => done(null, body),
  );
}
