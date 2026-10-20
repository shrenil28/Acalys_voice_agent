import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  CarrierCallStatus,
  CarrierEventEvidence,
  CarrierLifecycleObservation,
  CarrierWebhookAdapter,
  CarrierWebhookAuthenticationResult,
  CarrierWebhookRequest,
} from "../carrier-webhook-adapter.js";
import { normalizeCarrierNumber } from "../carrier-number-normalize.js";
import { decimalMicros } from "../http/money.js";

/**
 * Vonage's callbacks: proving they came from this account, then reading them.
 *
 * With signed callbacks on, every request carries `Authorization: Bearer <JWT>`, an HS256 token
 * keyed by the account's signature secret. The token authenticates the sender; its
 * `payload_hash` (the SHA-256 of the body) is what binds it to THIS body, so a token seen once
 * can never carry a body someone else wrote. Both are required:
 *
 * - the algorithm is HS256 exactly (never `none`, never anything the header could talk us into);
 * - `iss` is `Vonage` and `api_key` is this account's;
 * - `iat` is recent (Vonage documents no other replay protection), `exp` if present is not past;
 * - `payload_hash` is present and equals the hash of the exact bytes received.
 *
 * Vonage sends one URL per kind of request, so the route (`variant`) names the kind: the answer
 * route asks what to do with a call, the event route reports the caller's leg, and the dial
 * route reports the leg Vonage places into LiveKit. Every route identifies the call by the
 * conversation, which both legs share.
 */
export const VONAGE_ROUTES = ["answer", "event", "dial"] as const;
export type VonageRoute = (typeof VONAGE_ROUTES)[number];

/** How far a token's `iat` may be from now, either way. Vonage's retries are seconds apart. */
export const VONAGE_TOKEN_WINDOW_SECONDS = 600;
const MAX_TOKEN_LENGTH = 4096;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/**
 * The currency of every amount Vonage's APIs report. The `completed` event carries a bare `price`;
 * Vonage's API documentation states its amounts in euros (its Numbers API says so in words, and
 * its voice pricing is published in euros). Certification confirms it on a real call.
 */
export const VONAGE_PRICE_CURRENCY = "EUR";

function decodeJson(part: string): Record<string, unknown> | null {
  if (!BASE64URL.test(part)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function sameBytes(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The verified claims of a Vonage signed-callback JWT for exactly this body, or null. */
export function verifyVonageSignedRequest(input: {
  signatureSecret: string;
  apiKey: string;
  rawBody: Buffer;
  authorization: string | undefined;
  receivedAt: Date;
}): Record<string, unknown> | null {
  const match = /^Bearer +([^ ]+)$/i.exec(input.authorization ?? "");
  const token = match?.[1];
  if (!token || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((part) => BASE64URL.test(part))) return null;
  const [header, payload, signature] = parts as [string, string, string];
  if (decodeJson(header)?.alg !== "HS256") return null;
  const expected = createHmac("sha256", input.signatureSecret).update(`${header}.${payload}`, "utf8").digest();
  if (!sameBytes(Buffer.from(signature, "base64url"), expected)) return null;

  const claims = decodeJson(payload);
  if (!claims || claims.iss !== "Vonage" || claims.api_key !== input.apiKey) return null;
  const nowSeconds = input.receivedAt.getTime() / 1000;
  if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)
    || Math.abs(nowSeconds - claims.iat) > VONAGE_TOKEN_WINDOW_SECONDS) return null;
  if (claims.exp !== undefined && (typeof claims.exp !== "number" || claims.exp < nowSeconds)) return null;
  // Present and equal, always: without it the token would authenticate a body it never covered.
  if (typeof claims.payload_hash !== "string" || !/^[0-9a-fA-F]{64}$/.test(claims.payload_hash)) return null;
  const bodyHash = createHash("sha256").update(input.rawBody).digest();
  if (!sameBytes(Buffer.from(claims.payload_hash, "hex"), bodyHash)) return null;
  return claims;
}

/** The body's top-level scalars, in a prototype-less object; nested values are never read. */
function bodyScalars(rawBody: Buffer): Record<string, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (typeof value === "string") params[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) params[key] = String(value);
  }
  return { ...params };
}

function conversationId(params: Record<string, string>): string | null {
  const id = params.conversation_uuid;
  return id !== undefined && CONVERSATION_ID.test(id) ? id : null;
}

/** What a leg's `completed` event says it cost: its `uuid` and `price`, or nothing. */
function legCost(params: Record<string, string>, durationSeconds: number | null) {
  const legId = params.uuid;
  const micros = decimalMicros(params.price);
  if (legId === undefined || !CONVERSATION_ID.test(legId) || micros === null) return undefined;
  return { providerLegId: legId, micros, currency: VONAGE_PRICE_CURRENCY, billedSeconds: durationSeconds };
}

function seconds(value: string | undefined): number | null {
  if (value === undefined || !/^[0-9]{1,9}$/.test(value)) return null;
  return Number(value);
}

/** What the connect leg's status says about the caller's call, from Vonage's own status words. */
export function normalizeVonageLegStatus(
  status: string,
  durationSeconds: number | null,
): { status: CarrierCallStatus; observation: CarrierLifecycleObservation } | null {
  const notAnswered = (callStatus: CarrierCallStatus, code: string) => ({
    status: callStatus,
    observation: { settlement: { kind: "not_answered" as const, code }, terminal: { connected: false, endedReason: code } },
  });
  switch (status) {
    case "answered":
      return { status: "in-progress", observation: { settlement: { kind: "answered" } } };
    // A leg that ran for any time was answered, even if its `answered` event never arrived.
    case "completed":
      return durationSeconds !== null && durationSeconds > 0
        ? { status: "completed", observation: { settlement: { kind: "answered" } } }
        : null;
    case "unanswered":
    case "timeout":
      return notAnswered("no-answer", "carrier_reported_no_answer");
    case "busy":
      return notAnswered("busy", "carrier_reported_busy");
    case "cancelled":
      return notAnswered("canceled", "carrier_reported_canceled");
    case "rejected":
      return notAnswered("failed", "carrier_reported_rejected");
    case "failed":
      return notAnswered("failed", "carrier_reported_failed");
    default:
      return null;
  }
}

export class VonageWebhookAdapter implements CarrierWebhookAdapter {
  readonly eventKinds = ["inbound_call", "voice_status"] as const;

  constructor(private readonly credentials: { apiKey: string; signatureSecret: string }) {}

  authenticateAndNormalize(request: CarrierWebhookRequest): CarrierWebhookAuthenticationResult {
    if (request.form !== "signed_body") return { kind: "rejected" };
    const route = VONAGE_ROUTES.find((candidate) => candidate === request.variant);
    if (!route) return { kind: "rejected" };
    const claims = verifyVonageSignedRequest({
      signatureSecret: this.credentials.signatureSecret,
      apiKey: this.credentials.apiKey,
      rawBody: request.rawBody,
      authorization: request.headers.authorization,
      receivedAt: request.receivedAt,
    });
    if (!claims) return { kind: "rejected" };
    const params = bodyScalars(request.rawBody);
    if (!params) return { kind: "rejected" };
    const providerCallId = conversationId(params);
    if (!providerCallId) return { kind: "rejected" };

    // The event as sent: a redelivery carries the same bytes, whatever token it was re-signed with.
    const identity = {
      source: "canonical_digest" as const,
      key: createHash("sha256").update(JSON.stringify(["vonage", route]), "utf8").update(request.rawBody).digest("hex"),
    };
    const accountIdentifier = this.credentials.apiKey;
    const ignored = (): CarrierWebhookAuthenticationResult => ({ kind: "authenticated_ignored", identity });
    const occurred = params.timestamp ? new Date(params.timestamp) : null;
    const occurredAt = occurred && Number.isFinite(occurred.getTime()) ? occurred : null;
    const evidence = (facts: CarrierEventEvidence["facts"]): CarrierEventEvidence => ({ identity, sequence: null, occurredAt, facts });
    const status = params.status ?? "";
    const duration = seconds(params.duration);

    if (route === "answer") {
      // The answer URL is asked once, for an inbound call.
      const to = normalizeCarrierNumber(params.to);
      if (!to) return { kind: "rejected" };
      return {
        kind: "authenticated",
        evidence: evidence({ schemaVersion: 1, kind: "inbound_call" }),
        event: {
          schemaVersion: 1, kind: "inbound_call", provider: "vonage", accountIdentifier,
          providerCallId, to, from: normalizeCarrierNumber(params.from) ?? "",
        },
      };
    }

    if (route === "dial") {
      // The leg Vonage placed into LiveKit, reported against the caller's call.
      if (params.direction !== undefined && params.direction !== "outbound") return ignored();
      const leg = normalizeVonageLegStatus(status, duration);
      if (!leg) return ignored();
      const cost = status === "completed" ? legCost(params, duration) : undefined;
      return {
        kind: "authenticated",
        evidence: evidence({ schemaVersion: 1, kind: "voice_status", status: leg.status, durationSeconds: duration, sipResponseCode: null, answeredBy: null }),
        event: {
          schemaVersion: 1, kind: "voice_status", provider: "vonage", accountIdentifier, providerCallId, observation: leg.observation,
          ...(cost ? { cost } : {}),
        },
      };
    }

    // The caller's own leg. Only its end says anything: progress is the connect leg's to report.
    if (params.direction !== undefined && params.direction !== "inbound") return ignored();
    if (status !== "completed") return ignored();
    const connected = duration !== null && duration > 0;
    const cost = legCost(params, duration);
    return {
      kind: "authenticated",
      evidence: evidence({ schemaVersion: 1, kind: "voice_status", status: "completed", durationSeconds: duration, sipResponseCode: null, answeredBy: null }),
      event: {
        schemaVersion: 1, kind: "voice_status", provider: "vonage", accountIdentifier, providerCallId,
        observation: {
          settlement: { kind: "inconclusive" },
          terminal: { connected, endedReason: connected ? "carrier_completed" : "carrier_ended_unspecified" },
        },
        ...(cost ? { cost } : {}),
      },
    };
  }
}
