import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  CarrierCallStatus,
  CarrierEventEvidence,
  CarrierLifecycleObservation,
  CarrierWebhookAdapter,
  CarrierWebhookAuthenticationResult,
  CarrierWebhookRequest,
} from "../carrier-webhook-adapter.js";

/**
 * Plivo's webhooks: proving they came from this account, then reading them.
 *
 * Plivo's V3 signature is HMAC-SHA256, keyed by the account's Auth Token, over the URL it called,
 * then `?` and every POST parameter as `name` + `value` sorted by name (case-sensitive), then
 * `.` and the per-request nonce; base64. `X-Plivo-Signature-V3` may carry several signatures,
 * comma-separated (one per token), and one match suffices. The URL is Acalys' canonical route,
 * never the Host header, and the body is the exact form Plivo sent (strictly parsed upstream).
 *
 * Plivo signs no event id and no timestamp, so -- like Twilio -- a redelivery is recognised by a
 * digest of everything signed, and every consumer is idempotent.
 */

export const PLIVO_DIAL_CALLBACK_VARIANT = "dial_callback";

/** The string Plivo signs for a POST to `url` (which carries no query string) with `params`. */
export function plivoSignatureBase(url: string, params: Readonly<Record<string, string>>, nonce: string): string {
  const names = Object.keys(params).sort();
  const concatenated = names.map((name) => `${name}${params[name]}`).join("");
  return `${names.length > 0 ? `${url}?${concatenated}` : url}.${nonce}`;
}

export function verifyPlivoSignature(input: {
  authToken: string;
  url: string;
  params: Readonly<Record<string, string>>;
  signature: string | undefined;
  nonce: string | undefined;
}): boolean {
  if (!input.signature || !input.nonce || input.nonce.length > 256 || input.signature.length > 2048) return false;
  const expected = createHmac("sha256", input.authToken)
    .update(plivoSignatureBase(input.url, input.params, input.nonce), "utf8")
    .digest();
  return input.signature.split(",").some((candidate) => {
    const trimmed = candidate.trim();
    if (!/^[A-Za-z0-9+/]{43}=$/.test(trimmed)) return false;
    const given = Buffer.from(trimmed, "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

function digest(eventKind: string, variant: string, url: string, params: Readonly<Record<string, string>>): string {
  const pairs = Object.keys(params).sort().map((key) => [key, params[key]!]);
  return createHash("sha256").update(JSON.stringify(["plivo", eventKind, variant, url, pairs]), "utf8").digest("hex");
}

function bounded(value: string | undefined, max: number): number | null {
  if (!value || !/^[0-9]{1,10}$/.test(value)) return null;
  const parsed = Number(value);
  return parsed <= max ? parsed : null;
}

/** What the hangup URL's `CallStatus` says about the caller's call. */
export function normalizePlivoHangup(callStatus: string, billedSeconds: number | null): {
  status: CarrierCallStatus;
  observation: CarrierLifecycleObservation;
} {
  const notAnswered = (status: CarrierCallStatus, code: string) => ({
    status,
    observation: { settlement: { kind: "not_answered" as const, code }, terminal: { connected: false, endedReason: code } },
  });
  switch (callStatus) {
    case "completed":
      // A completed call that billed nothing never connected; one that billed did.
      if (billedSeconds === null) {
        return { status: "completed", observation: { settlement: { kind: "inconclusive" }, terminal: { connected: false, endedReason: "carrier_completed" } } };
      }
      return billedSeconds > 0
        ? { status: "completed", observation: { settlement: { kind: "answered" }, terminal: { connected: true, endedReason: "carrier_completed" } } }
        : notAnswered("completed", "carrier_completed_without_connecting");
    case "busy":
      return notAnswered("busy", "carrier_reported_busy");
    case "no-answer":
    case "timeout":
      return notAnswered("no-answer", "carrier_reported_no_answer");
    case "cancel":
      return notAnswered("canceled", "carrier_reported_canceled");
    case "failed":
      return notAnswered("failed", "carrier_reported_failed");
    default:
      return { status: "other", observation: { settlement: { kind: "inconclusive" } } };
  }
}

export class PlivoWebhookAdapter implements CarrierWebhookAdapter {
  readonly eventKinds = ["inbound_call", "voice_status"] as const;

  constructor(private readonly credentials: { authId: string; authToken: string }) {}

  authenticateAndNormalize(request: CarrierWebhookRequest): CarrierWebhookAuthenticationResult {
    if (request.form !== "form") return { kind: "rejected" };
    const params = request.params;
    const valid = verifyPlivoSignature({
      authToken: this.credentials.authToken,
      url: request.canonicalUrl,
      params,
      signature: request.signature,
      nonce: request.headers?.["x-plivo-signature-v3-nonce"],
    });
    if (!valid) return { kind: "rejected" };

    const variant = request.variant ?? "";
    const identity = { source: "canonical_digest" as const, key: digest(request.eventKind, variant, request.canonicalUrl, params) };
    const accountIdentifier = this.credentials.authId;

    if (request.eventKind === "inbound_call") {
      const callId = params.CallUUID ?? "";
      const to = params.To ?? "";
      if (callId === "" || callId.length > 128 || to === "") return { kind: "rejected" };
      // Plivo also calls the answer URL for calls it places itself; only an inbound call is admitted.
      if (params.Direction && params.Direction !== "inbound") return { kind: "authenticated_ignored", identity };
      return {
        kind: "authenticated",
        evidence: { identity, sequence: null, occurredAt: null, facts: { schemaVersion: 1, kind: "inbound_call" } },
        event: {
          schemaVersion: 1, kind: "inbound_call", provider: "plivo", accountIdentifier,
          providerCallId: callId, to: `+${to.replace(/^\+/, "")}`, from: params.From ? `+${params.From.replace(/^\+/, "")}` : "",
        },
      };
    }
    if (request.eventKind !== "voice_status") return { kind: "rejected" };

    // The <Dial> callback: the leg Plivo placed into LiveKit, reported against the caller's call.
    if (variant === PLIVO_DIAL_CALLBACK_VARIANT) {
      const callerLeg = params.DialALegUUID ?? params.CallUUID ?? "";
      if (callerLeg === "" || callerLeg.length > 128) return { kind: "rejected" };
      const action = params.DialAction ?? "";
      let status: CarrierCallStatus;
      let observation: CarrierLifecycleObservation;
      if (action === "answer" || action === "connected") {
        status = "in-progress";
        observation = { settlement: { kind: "answered" } };
      } else if (action === "hangup" && (params.DialBLegUUID ?? "") === "") {
        // The leg into LiveKit ended without ever being answered: the caller's call never connects.
        status = "failed";
        observation = {
          settlement: { kind: "not_answered", code: "carrier_reported_failed" },
          terminal: { connected: false, endedReason: "carrier_reported_failed" },
        };
      } else {
        return { kind: "authenticated_ignored", identity };
      }
      return {
        kind: "authenticated",
        evidence: {
          identity, sequence: null, occurredAt: null,
          // Plivo's hangup cause codes are its own four-digit codes, not SIP responses.
          facts: { schemaVersion: 1, kind: "voice_status", status, durationSeconds: null, sipResponseCode: null, answeredBy: null },
        },
        event: { schemaVersion: 1, kind: "voice_status", provider: "plivo", accountIdentifier, providerCallId: callerLeg, observation },
      };
    }

    // The application's hangup URL: the caller's call has ended.
    const callId = params.CallUUID ?? "";
    if (callId === "" || callId.length > 128) return { kind: "rejected" };
    const billed = bounded(params.BillDuration, 2_147_483_647);
    const { status, observation } = normalizePlivoHangup((params.CallStatus ?? "").toLowerCase(), billed);
    return {
      kind: "authenticated",
      evidence: {
        identity, sequence: null, occurredAt: null,
        facts: {
          schemaVersion: 1, kind: "voice_status", status,
          durationSeconds: bounded(params.Duration, 2_147_483_647),
          sipResponseCode: null,
          answeredBy: null,
        },
      },
      event: { schemaVersion: 1, kind: "voice_status", provider: "plivo", accountIdentifier, providerCallId: callId, observation },
    };
  }
}
