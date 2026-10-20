/**
 * `twilio` is CommonJS. Default import plus destructuring works in both Vitest and native ESM.
 */
import { createHash } from "node:crypto";
import twilioSdk from "twilio";
import type {
  CarrierAnsweredBy,
  CarrierCallStatus,
  CarrierEventEvidence,
  CarrierLifecycleObservation,
  CarrierWebhookAdapter,
  CarrierWebhookAuthenticationResult,
  CarrierWebhookRequest,
} from "../carrier-webhook-adapter.js";
import type { TwilioCredentials } from "./twilio-credentials.js";

const { validateRequest } = twilioSdk;

/** Convert Twilio status vocabulary into the carrier-neutral lifecycle evidence contract. */
export function normalizeTwilioVoiceStatus(
  status: string,
  callDurationSeconds: number | null,
): CarrierLifecycleObservation {
  switch (status) {
    case "in-progress":
      return { settlement: { kind: "answered" } };
    case "completed":
      if (callDurationSeconds === null) return { settlement: { kind: "inconclusive" } };
      return callDurationSeconds > 0
        ? {
            settlement: { kind: "answered" },
            terminal: { connected: true, endedReason: "carrier_completed" },
          }
        : {
            settlement: { kind: "not_answered", code: "carrier_completed_without_connecting" },
            terminal: { connected: false, endedReason: "carrier_completed_without_connecting" },
          };
    case "busy":
      return {
        settlement: { kind: "not_answered", code: "carrier_reported_busy" },
        terminal: { connected: false, endedReason: "carrier_reported_busy" },
      };
    case "no-answer":
      return {
        settlement: { kind: "not_answered", code: "carrier_reported_no_answer" },
        terminal: { connected: false, endedReason: "carrier_reported_no_answer" },
      };
    case "canceled":
      return {
        settlement: { kind: "not_answered", code: "carrier_reported_canceled" },
        terminal: { connected: false, endedReason: "carrier_reported_canceled" },
      };
    case "failed":
      return {
        settlement: { kind: "not_answered", code: "carrier_reported_failed" },
        terminal: { connected: false, endedReason: "carrier_reported_failed" },
      };
    default:
      return { settlement: { kind: "inconclusive" } };
  }
}

function duration(value: string | undefined): number | null {
  if (!value || !/^[0-9]+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

const CALL_STATUSES: ReadonlySet<string> = new Set([
  "queued", "initiated", "ringing", "in-progress", "completed", "busy", "no-answer", "canceled", "failed",
]);
const ANSWERED_BY: ReadonlySet<string> = new Set([
  "human", "machine_start", "machine_end_beep", "machine_end_silence", "machine_end_other", "fax", "unknown",
]);

function boundedInteger(value: string | undefined, max: number): number | null {
  if (!value || !/^[0-9]{1,10}$/.test(value)) return null;
  const parsed = Number(value);
  return parsed <= max ? parsed : null;
}

/**
 * Twilio signs no per-event id -- its `I-Twilio-Idempotency-Token` is an unsigned header -- so a
 * redelivery is recognised by a digest of exactly what was signed: the canonical URL and every
 * parameter. Encoded unambiguously (JSON of sorted pairs), unlike the signature base, whose bare
 * `key + value` concatenation could make two different bodies collide and drop a real event.
 */
export function twilioCanonicalDigest(
  eventKind: string,
  canonicalUrl: string,
  params: Readonly<Record<string, string>>,
): string {
  const pairs = Object.keys(params).sort().map((key) => [key, params[key]!]);
  return createHash("sha256").update(JSON.stringify(["twilio", eventKind, canonicalUrl, pairs]), "utf8").digest("hex");
}

/** The ledger's view of an authenticated Twilio request: identity, ordering and redacted facts. */
export function twilioEventEvidence(
  eventKind: "inbound_call" | "voice_status" | "call_refer",
  canonicalUrl: string,
  params: Readonly<Record<string, string>>,
): CarrierEventEvidence {
  const identity = { source: "canonical_digest" as const, key: twilioCanonicalDigest(eventKind, canonicalUrl, params) };
  if (eventKind === "inbound_call" || eventKind === "call_refer") {
    return { identity, sequence: null, occurredAt: null, facts: { schemaVersion: 1, kind: eventKind } };
  }
  const timestamp = params.Timestamp ? Date.parse(params.Timestamp) : Number.NaN;
  const answeredBy = params.AnsweredBy ?? "";
  const sipResponseCode = boundedInteger(params.SipResponseCode, 699);
  return {
    identity,
    sequence: boundedInteger(params.SequenceNumber, 2_147_483_647),
    occurredAt: Number.isFinite(timestamp) ? new Date(timestamp) : null,
    facts: {
      schemaVersion: 1,
      kind: "voice_status",
      status: (CALL_STATUSES.has(params.CallStatus ?? "") ? params.CallStatus : "other") as CarrierCallStatus,
      durationSeconds: boundedInteger(params.CallDuration, 2_147_483_647),
      sipResponseCode: sipResponseCode !== null && sipResponseCode >= 100 ? sipResponseCode : null,
      answeredBy: ANSWERED_BY.has(answeredBy) ? answeredBy as CarrierAnsweredBy : null,
    },
  };
}

/** Signature verification and parsing are one boundary: no unauthenticated body becomes data. */
export class TwilioWebhookAdapter implements CarrierWebhookAdapter {
  readonly eventKinds = ["inbound_call", "voice_status", "call_refer"] as const;

  constructor(private readonly credentials: TwilioCredentials) {}

  authenticateAndNormalize(request: CarrierWebhookRequest): CarrierWebhookAuthenticationResult {
    // Twilio signs a form together with its URL; a signed-body request is not Twilio's.
    if (request.form !== "form") return { kind: "rejected" };
    const input = request;
    let valid = false;
    try {
      valid = validateRequest(
        this.credentials.authToken,
        input.signature,
        input.canonicalUrl,
        input.params as Record<string, string>,
      );
    } catch {
      return { kind: "rejected" };
    }
    if (!valid) return { kind: "rejected" };

    const accountIdentifier = input.params.AccountSid ?? "";
    const providerCallId = input.params.CallSid ?? "";
    if (accountIdentifier === "" || providerCallId === "") return { kind: "rejected" };

    if (input.eventKind === "call_refer") {
      const target = input.params.ReferTransferTarget ?? "";
      if (target === "") return { kind: "rejected" };
      return {
        kind: "authenticated",
        evidence: twilioEventEvidence("call_refer", input.canonicalUrl, input.params),
        event: {
          schemaVersion: 1,
          kind: "call_refer",
          provider: "twilio",
          accountIdentifier,
          providerCallId,
          parentProviderCallId: input.params.ParentCallSid || null,
          target,
        },
      };
    }

    if (input.eventKind === "inbound_call") {
      const to = input.params.To ?? "";
      if (to === "") return { kind: "rejected" };
      return {
        kind: "authenticated",
        evidence: twilioEventEvidence("inbound_call", input.canonicalUrl, input.params),
        event: {
          schemaVersion: 1,
          kind: "inbound_call",
          provider: "twilio",
          accountIdentifier,
          providerCallId,
          to,
          from: input.params.From ?? "",
        },
      };
    }

    return {
      kind: "authenticated",
      evidence: twilioEventEvidence("voice_status", input.canonicalUrl, input.params),
      event: {
        schemaVersion: 1,
        kind: "voice_status",
        provider: "twilio",
        accountIdentifier,
        providerCallId,
        observation: normalizeTwilioVoiceStatus(
          input.params.CallStatus ?? "",
          duration(input.params.CallDuration),
        ),
      },
    };
  }
}
