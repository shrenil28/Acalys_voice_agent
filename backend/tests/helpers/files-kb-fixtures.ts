import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { expect } from "vitest";
import { sessionCookie } from "./integration-app.js";

/**
 * Shared fixtures for the Files + Knowledge Base suites.
 *
 * The upload helper deliberately drives the REAL two-step flow -- initiate, then PUT the
 * bytes -- rather than inserting rows. A helper that wrote `status = 'ready'` directly would
 * make every test that depends on a ready File prove nothing about the lifecycle that
 * produces one.
 */

export function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

export function sha256(body: Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}

/** An isolated object-storage root per suite, so suites cannot see each other's objects. */
export async function isolatedStorageRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "acalys-files-test-"));
}

export async function signup(app: NestFastifyApplication, email: string, organizationName: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

export async function initiateUpload(
  app: NestFastifyApplication,
  cookie: string,
  input: { filename: string; body: Buffer; contentType?: string; withChecksum?: boolean; name?: string },
  idempotencyKey = `test_${Math.random().toString(36).slice(2)}`,
) {
  return app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/files",
    headers: { cookie, "idempotency-key": idempotencyKey },
    payload: {
      filename: input.filename,
      contentType: input.contentType ?? "application/octet-stream",
      sizeBytes: input.body.byteLength,
      ...(input.withChecksum === false ? {} : { checksumSha256: sha256(input.body) }),
      ...(input.name ? { name: input.name } : {}),
    },
  });
}

export async function putContent(
  app: NestFastifyApplication,
  cookie: string,
  fileId: string,
  body: Buffer,
) {
  return app.getHttpAdapter().getInstance().inject({
    method: "PUT",
    url: `/dashboard/v1/files/${fileId}/content`,
    headers: { cookie, "content-type": "application/octet-stream" },
    payload: body,
  });
}

/** Initiate + upload, asserting both steps. Returns the File as the API reports it. */
export async function uploadFile(
  app: NestFastifyApplication,
  cookie: string,
  filename: string,
  content: string | Buffer,
): Promise<any> {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const initiated = await initiateUpload(app, cookie, { filename, body });
  expect(initiated.statusCode).toBe(201);
  const reserved = json<any>(initiated);
  expect(reserved.status).toBe("awaiting_upload");

  const uploaded = await putContent(app, cookie, reserved.id, body);
  expect(uploaded.statusCode).toBe(200);
  return json<any>(uploaded);
}

export async function createKnowledgeBase(
  app: NestFastifyApplication,
  cookie: string,
  payload: Record<string, unknown>,
  idempotencyKey = `kb_${Math.random().toString(36).slice(2)}`,
) {
  return app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/knowledge-bases",
    headers: { cookie, "idempotency-key": idempotencyKey },
    payload,
  });
}

/**
 * A single-page PDF with a real text layer, built byte by byte.
 *
 * Generated rather than checked in as a binary fixture: the bytes are visible and
 * reviewable here, and the test asserts against text it can see being written into the
 * content stream.
 */
export function buildPdf(text: string): Buffer {
  const content = `BT /F1 24 Tf 72 700 Td (${text.replace(/[()\\]/g, "")}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, "latin1");
}
