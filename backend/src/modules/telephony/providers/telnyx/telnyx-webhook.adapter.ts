import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type {
  CarrierCallStatus,
  CarrierEventEvidence,
  CarrierLifecycleObservation,
  CarrierWebhookAdapter,
  CarrierWebhookAuthenticationResult,
  CarrierWebhookRequest,
} from "../carrier-webhook-adapter.js";
import { telnyxAccountIdentifier, type TelnyxCredentials } from "./telnyx-credentials.js";
import { telnyxCallerLegFromState } from "./telnyx-call-commands.adapter.js";

/**
 * Telnyx Call Control events: proving they came from this account, then reading them.
 *
 * Telnyx signs `timestamp + "|" + body` with the account's Ed25519 private key and sends the
 * signature (base64) and the Unix timestamp as `telnyx-signature-ed25519` and
 * `telnyx-timestamp`. The body is verified as the exact bytes that arrived; nothing is parsed
 * until the signature holds, so no unauthenticated byte ever becomes data.
 *
 * The timestamp is inside the signed message, which is what makes a replay window meaningful:
 * a captured request cannot be re-sent with a fresh timestamp. The event id is inside the
 * signed body too, so it -- unlike Twilio's unsigned idempotency header -- is a sound ledger
 * identity for recognising redeliveries.
 */

/** How far a signed timestamp may be from receipt, either way. The Standard Webhooks default. */
export const TELNYX_SIGNATURE_TOLERANCE_SECONDS = 300;
const MAX_BODY_BYTES = 64 * 1024;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const MAX_ID_LENGTH = 128;

export function telnyxPublicKey(publicKey: string): KeyObject {
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey, "base64")]),
    format: "der",
    type: "spki",
  });
}

/** Whether `signature` is this account's signature over `timestamp|body`, within the window. */
export function verifyTelnyxSignature(input: {
  publicKey: KeyObject;
  rawBody: Buffer;
  signature: string | undefined;
  timestamp: string | undefined;
  receivedAt: Date;
}): boolean {
  const { signature, timestamp } = input;
  if (!signature || !timestamp || !/^[0-9]{1,12}$/.test(timestamp)) return false;
  if (!/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false;
  const skew = Math.abs(input.receivedAt.getTime() / 1000 - Number(timestamp));
  if (!(skew <= TELNYX_SIGNATURE_TOLERANCE_SECONDS)) return false;
  try {
    return verify(
      null,
      Buffer.concat([Buffer.from(`${timestamp}|`, "utf8"), input.rawBody]),
      input.publicKey,
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}

type TelnyxEvent = {
  readonly id: string;
  readonly eventType: string;
  readonly occurredAt: Date | null;
  readonly payload: Readonly<Record<string, unknown>>;
};

/** The signed body as an event, or null for anything that is not one. Called only after verification. */
function readEvent(rawBody: Buffer): TelnyxEvent | null {
  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return null;
  }
  const data = (body as { data?: unknown } | null)?.data as Record<string, unknown> | undefined;
  if (!data || typeof data !== "object" || data.record_type !== "event") return null;
  const payload = data.payload;
  if (typeof data.id !== "string" || data.id === "" || data.id.length > MAX_ID_LENGTH) return null;
  if (typeof data.event_type !== "string" || !/^[a-z0-9_.]{1,64}$/.test(data.event_type)) return null;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const occurred = typeof data.occurred_at === "string" ? Date.parse(data.occurred_at) : Number.NaN;
  return {
    id: data.id,
    eventType: data.event_type,
    occurredAt: Number.isFinite(occurred) ? new Date(occurred) : null,
    payload: payload as Record<string, unknown>,
  };
}

function text(value: unknown, max = MAX_ID_LENGTH): string | null {
  return typeof value === "string" && value !== "" && value.length <= max ? value : null;
}

/** What a `call.hangup` says about the call: a status for the ledger and a lifecycle observation. */
export function normalizeTelnyxHangup(cause: string): { status: CarrierCallStatus; observation: CarrierLifecycleObservation } {
  const notAnswered = (status: CarrierCallStatus, code: string) => ({
    status,
    observation: { settlement: { kind: "not_answered" as const, code }, terminal: { connected: false, endedReason: code } },
  });
  switch (cause) {
    case "normal_clearing":
    case "time_limit":
      // Only a connected call clears normally; one that never connected ends as a cancel, a
      // busy, a no-answer or a rejection. Connection itself is settled by `call.bridged`.
      return {
        status: "completed",
        observation: { settlement: { kind: "inconclusive" }, terminal: { connected: true, endedReason: "carrier_completed" } },
      };
    case "user_busy":
      return notAnswered("busy", "carrier_reported_busy");
    case "no_answer":
    case "timeout":
      return notAnswered("no-answer", "carrier_reported_no_answer");
    case "originator_cancel":
      return notAnswered("canceled", "carrier_reported_canceled");
    case "call_rejected":
      return notAnswered("failed", "carrier_reported_rejected");
    case "not_found":
      return notAnswered("failed", "carrier_reported_failed");
    default:
      // `unspecified`, or a cause added later: the call is over, but whether it connected is not
      // said. Not-connected evidence never ends a call already proven answered.
      return {
        status: "other",
        observation: { settlement: { kind: "inconclusive" }, terminal: { connected: false, endedReason: "carrier_ended_unspecified" } },
      };
  }
}

/**
 * A Telnyx money string ("0.0106") as millionths, by string arithmetic so no binary float
 * touches an amount. More than six decimals (never seen) rounds half up; anything that is not a
 * plain non-negative decimal is refused.
 */
export function telnyxMicros(value: unknown): number | null {
  if (typeof value !== "string" || !/^[0-9]{1,12}(\.[0-9]{1,12})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const padded = `${fraction}0000000`;
  let micros = Number(whole) * 1_000_000 + Number(padded.slice(0, 6));
  if (Number(padded[6]) >= 5) micros += 1;
  return Number.isSafeInteger(micros) ? micros : null;
}

function sipCode(value: unknown): number | null {
  if (typeof value !== "string" || !/^[1-6][0-9]{2}$/.test(value)) return null;
  return Number(value);
}

export class TelnyxWebhookAdapter implements CarrierWebhookAdapter {
  readonly eventKinds = ["inbound_call", "voice_status", "call_cost"] as const;
  private readonly key: KeyObject;
  private readonly accountIdentifier: string;

  constructor(credentials: TelnyxCredentials) {
    this.key = telnyxPublicKey(credentials.publicKey);
    this.accountIdentifier = telnyxAccountIdentifier(credentials);
  }

  authenticateAndNormalize(request: CarrierWebhookRequest): CarrierWebhookAuthenticationResult {
    if (request.form !== "signed_body" || request.rawBody.length > MAX_BODY_BYTES) return { kind: "rejected" };
    const authentic = verifyTelnyxSignature({
      publicKey: this.key,
      rawBody: request.rawBody,
      signature: request.headers["telnyx-signature-ed25519"],
      timestamp: request.headers["telnyx-timestamp"],
      receivedAt: request.receivedAt,
    });
    if (!authentic) return { kind: "rejected" };

    // Signed, yet not an event envelope Telnyx documents: refused rather than guessed at.
    const event = readEvent(request.rawBody);
    if (!event) return { kind: "rejected" };
    const identity = { source: "provider_event_id" as const, key: event.id };
    const providerCallId = text(event.payload.call_control_id);
    const carrierApplicationId = text(event.payload.connection_id);
    if (!providerCallId || !carrierApplicationId) return { kind: "authenticated_ignored", identity };

    const evidence = (facts: CarrierEventEvidence["facts"]): CarrierEventEvidence => ({
      identity, sequence: null, occurredAt: event.occurredAt, facts,
    });

    if (event.eventType === "call.initiated") {
      // Legs Acalys placed (the bridge to LiveKit, a transfer) arrive here too, as outgoing.
      if (event.payload.direction !== "incoming") return { kind: "authenticated_ignored", identity };
      const to = text(event.payload.to, 256);
      if (!to) return { kind: "rejected" };
      return {
        kind: "authenticated",
        evidence: evidence({ schemaVersion: 1, kind: "inbound_call" }),
        event: {
          schemaVersion: 1,
          kind: "inbound_call",
          provider: "telnyx",
          accountIdentifier: this.accountIdentifier,
          providerCallId,
          to,
          from: text(event.payload.from, 256) ?? "",
          carrierApplicationId,
        },
      };
    }

    // An event on the leg Acalys placed into LiveKit names the caller's leg in its state. That
    // leg connecting is evidence the caller's call connected, and that leg failing BEFORE it
    // connected is evidence it never will. Its ordinary end is not the caller's (the caller's
    // own leg reports that), so it is not read as the call ending.
    const callerLeg = telnyxCallerLegFromState(event.payload.client_state);
    const placedLeg = callerLeg !== null && callerLeg !== providerCallId;
    if (placedLeg && event.eventType === "call.hangup") {
      const cause = typeof event.payload.hangup_cause === "string" ? event.payload.hangup_cause : "";
      if (normalizeTelnyxHangup(cause).observation.settlement.kind !== "not_answered") {
        return { kind: "authenticated_ignored", identity };
      }
    }
    const subjectCallId = placedLeg ? callerLeg : providerCallId;

    if (event.eventType === "call.cost") {
      // Only a completed costing is a cost; anything else says nothing about the price.
      if (event.payload.status !== "success") return { kind: "authenticated_ignored", identity };
      const micros = telnyxMicros(event.payload.total_cost);
      const parts = Array.isArray(event.payload.cost_parts) ? event.payload.cost_parts as Array<Record<string, unknown>> : [];
      const currencies = new Set(parts.map((part) => part.currency).filter((currency) => typeof currency === "string"));
      const currency = currencies.size === 1 ? [...currencies][0] as string : null;
      if (micros === null || !currency || !/^[A-Z]{3}$/.test(currency)) return { kind: "authenticated_ignored", identity };
      const billed = event.payload.billed_duration_secs;
      const billedSeconds = typeof billed === "number" && Number.isInteger(billed) && billed >= 0 ? billed : null;
      return {
        kind: "authenticated",
        evidence: evidence({ schemaVersion: 1, kind: "call_cost", micros, currency, billedSeconds }),
        event: {
          schemaVersion: 1,
          kind: "call_cost",
          provider: "telnyx",
          accountIdentifier: this.accountIdentifier,
          providerCallId: subjectCallId,
          providerLegId: providerCallId,
          carrierApplicationId,
          cost: { micros, currency, billedSeconds },
        },
      };
    }

    let status: CarrierCallStatus;
    let observation: CarrierLifecycleObservation;
    let sipResponseCode: number | null = null;
    if (event.eventType === "call.bridged" || event.eventType === "call.answered") {
      status = "in-progress";
      observation = { settlement: { kind: "answered" } };
    } else if (event.eventType === "call.hangup") {
      const cause = typeof event.payload.hangup_cause === "string" ? event.payload.hangup_cause : "";
      ({ status, observation } = normalizeTelnyxHangup(cause));
      sipResponseCode = sipCode(event.payload.sip_hangup_cause);
    } else {
      return { kind: "authenticated_ignored", identity };
    }
    return {
      kind: "authenticated",
      evidence: evidence({ schemaVersion: 1, kind: "voice_status", status, durationSeconds: null, sipResponseCode, answeredBy: null }),
      event: {
        schemaVersion: 1,
        kind: "voice_status",
        provider: "telnyx",
        accountIdentifier: this.accountIdentifier,
        providerCallId: subjectCallId,
        observation,
        carrierApplicationId,
      },
    };
  }
}
