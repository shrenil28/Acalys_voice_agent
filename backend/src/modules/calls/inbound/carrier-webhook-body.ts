import { parse as parseQueryString } from "node:querystring";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";

/** Carrier webhooks are small; anything larger is not one, whatever the global body limit. */
export const CARRIER_WEBHOOK_MAX_BODY_BYTES = 64 * 1024;
/** Twilio sends a few dozen parameters; a ceiling keeps signature work bounded. */
export const CARRIER_WEBHOOK_MAX_PARAMETERS = 200;
const CARRIER_ROUTE_PREFIX = "/carrier/";

type RequestWithCarrierBody = { url?: string; carrierRawBody?: Buffer };

/**
 * The bytes exactly as the carrier sent them, for a carrier route; undefined elsewhere.
 *
 * Signature-first ingress verifies what ARRIVED, not what a general-purpose parser made of it:
 * a lenient decoder, a duplicate key folded into an array, or a parameter limit silently
 * truncating a body would each mean verifying something other than the signed message.
 */
export function carrierRawBody(request: unknown): Buffer | undefined {
  const raw = (request as RequestWithCarrierBody).carrierRawBody;
  return Buffer.isBuffer(raw) ? raw : undefined;
}

/**
 * Registers the form-body parser, keeping the raw bytes for carrier routes only.
 *
 * Replaces Nest's default `application/x-www-form-urlencoded` parser (which Nest then does not
 * register). Every other route parses exactly as before -- a flat object, repeated keys as
 * arrays -- and no other route's raw body is retained. JSON parsing is untouched: Nest's JSON
 * parser is Fastify's default one, which remains registered.
 *
 * Called from both `main.ts` and the integration-test harness, so tests exercise the same
 * ingress as production.
 */
export function configureCarrierWebhookBodyParser(app: NestFastifyApplication): void {
  const instance = app.getHttpAdapter().getInstance();
  const { bodyLimit, onProtoPoisoning, onConstructorPoisoning } = instance.initialConfig;
  app.useBodyParser("application/x-www-form-urlencoded", { bodyLimit }, (request, body, done) => {
    if ((request.url ?? "").startsWith(CARRIER_ROUTE_PREFIX)) {
      (request as unknown as RequestWithCarrierBody).carrierRawBody = body;
    }
    done(null, { ...parseQueryString(body.toString("utf8")) });
  });
  /**
   * JSON too, for carriers that sign a JSON body byte for byte (Telnyx).
   *
   * Parsing is Fastify's own default JSON parser with the instance's own poisoning settings --
   * the exact parser Nest would otherwise register -- so no route parses differently. The only
   * change is that a carrier route also keeps the bytes that arrived.
   */
  const parseJson = instance.getDefaultJsonParser(onProtoPoisoning ?? "error", onConstructorPoisoning ?? "error");
  instance.removeContentTypeParser("application/json");
  app.useBodyParser("application/json", { bodyLimit }, (request, body, done) => {
    if ((request.url ?? "").startsWith(CARRIER_ROUTE_PREFIX)) {
      (request as unknown as RequestWithCarrierBody).carrierRawBody = body;
    }
    parseJson(request as never, body.toString("utf8"), done);
  });
}

/**
 * The carrier's form parameters, parsed strictly from the raw bytes, or null.
 *
 * Null for anything a carrier would never sign: an oversized body, too many parameters, a
 * repeated key, or bytes that are not valid form encoding. Refusing is safer than choosing one
 * reading of an ambiguous body and verifying that.
 */
export function parseCarrierForm(raw: Buffer | undefined): Record<string, string> | null {
  if (!raw || raw.length > CARRIER_WEBHOOK_MAX_BODY_BYTES) return null;
  const text = raw.toString("utf8");
  // Form encoding is ASCII; a replacement character means the bytes were not valid UTF-8.
  if (text.includes("�") || /[^\x20-\x7e]/.test(text)) return null;
  if (text === "") return {};
  const fields = text.split("&");
  if (fields.length > CARRIER_WEBHOOK_MAX_PARAMETERS) return null;
  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const field of fields) {
    const separator = field.indexOf("=");
    const rawKey = separator === -1 ? field : field.slice(0, separator);
    const rawValue = separator === -1 ? "" : field.slice(separator + 1);
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      value = decodeURIComponent(rawValue.replace(/\+/g, " "));
    } catch {
      return null;
    }
    if (key === "" || Object.prototype.hasOwnProperty.call(params, key)) return null;
    params[key] = value;
  }
  return { ...params };
}

/**
 * The top-level scalar fields of a carrier's JSON body, as strings (Cloudonix). Nested objects
 * (Cloudonix's `SessionData`) are skipped: nothing Acalys acts on is read from them. Bounded like
 * a form, and copied into a prototype-less object, so a hostile key cannot reach any prototype.
 */
export function parseCarrierJsonScalars(raw: Buffer | undefined): Record<string, string> | null {
  if (!raw || raw.length > CARRIER_WEBHOOK_MAX_BODY_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > CARRIER_WEBHOOK_MAX_PARAMETERS) return null;
  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of entries) {
    if (key === "" || key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (typeof value === "string") params[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) params[key] = String(value);
    else if (typeof value === "boolean") params[key] = value ? "true" : "false";
  }
  return { ...params };
}
