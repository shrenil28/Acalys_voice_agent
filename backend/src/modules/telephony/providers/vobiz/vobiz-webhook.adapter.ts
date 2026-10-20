import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  CarrierCallStatus,
  CarrierEventEvidence,
  CarrierLifecycleObservation,
  CarrierReplayGuard,
  CarrierWebhookAdapter,
  CarrierWebhookAuthenticationResult,
  CarrierWebhookRequest,
} from "../carrier-webhook-adapter.js";

/**
 * Vobiz's callbacks: proving they came from this account, then reading them.
 *
 * Vobiz's V3 signature is HMAC-SHA256, keyed by the account's Auth Token, over the URL it called
 * (query stripped) then `.` and a per-request nonce; base64. It covers NOTHING in the body. So:
 *
 * - The URL is Acalys' canonical route, never the Host header: the signature then proves Vobiz
 *   called this route of this application, for this account.
 * - The nonce is single-use. The adapter hands back a replay guard binding the nonce to a digest
 *   of the whole request; the authentication path refuses the nonce with any other request. A
 *   genuine signature can therefore never carry a body someone else wrote.
 * - What the body claims is still only claimed. The answer route confirms the call with Vobiz's
 *   live-call API before any room address is released, and the hangup route settles from the
 *   account's own call record, not from the form.
 *
 * Vobiz sends signature headers only once callback credentials are set on the account in its
 * console. An unsigned callback is refused like any other failure to authenticate; the controller
 * logs which of the two it was (never a value), because only that tells an operator the setup
 * step is missing.
 */

export const VOBIZ_DIAL_CALLBACK_VARIANT = "dial_callback";

/** Vobiz's nonces are 20-digit strings; a little headroom, never unbounded. */
const NONCE_PATTERN = /^[0-9]{8,64}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
const MAX_CALL_ID_LENGTH = 128;

export function vobizSignatureBase(url: string, nonce: string): string {
  return `${url}.${nonce}`;
}

export function verifyVobizSignature(input: {
  authToken: string;
  url: string;
  signature: string | undefined;
  nonce: string | undefined;
}): boolean {
  if (!input.signature || !input.nonce) return false;
  if (!NONCE_PATTERN.test(input.nonce) || !SIGNATURE_PATTERN.test(input.signature)) return false;
  const expected = createHmac("sha256", input.authToken).update(vobizSignatureBase(input.url, input.nonce), "utf8").digest();
  const given = Buffer.from(input.signature, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Whether a request carried Vobiz's V3 signature headers at all: the one fact logged for setup. */
export function vobizRequestIsSigned(headers: Readonly<Record<string, string | undefined>> | undefined): boolean {
  return Boolean(headers?.["x-vobiz-signature-v3"] && headers["x-vobiz-signature-v3-nonce"]);
}

function sortedPairs(params: Readonly<Record<string, string>>): Array<[string, string]> {
  return Object.keys(params).sort().map((key) => [key, params[key]!]);
}

/** Ledger identity: the event as sent, without the nonce, so a retry re-signed afresh is one event. */
function identityDigest(eventKind: string, variant: string, url: string, params: Readonly<Record<string, string>>): string {
  return createHash("sha256").update(JSON.stringify(["vobiz", eventKind, variant, url, sortedPairs(params)]), "utf8").digest("hex");
}

/** Replay binding: the whole request the nonce first arrived with. */
function requestDigest(
  eventKind: string,
  variant: string,
  url: string,
  params: Readonly<Record<string, string>>,
  signature: string,
  nonce: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify(["vobiz", eventKind, variant, url, sortedPairs(params), signature, nonce]), "utf8")
    .digest("hex");
}

/** Vobiz writes numbers with or without `+`; Acalys compares E.164. Anything else is no number. */
export function vobizE164(value: string | undefined): string | null {
  if (!value) return null;
  const digits = value.startsWith("+") ? value.slice(1) : value;
  return /^[1-9][0-9]{6,14}$/.test(digits) ? `+${digits}` : null;
}

function callId(value: string | undefined): string | null {
  return value && value.length <= MAX_CALL_ID_LENGTH && /^[\x21-\x7e]+$/.test(value) ? value : null;
}

/**
 * What a hangup cause says about a leg, from Vobiz's (FreeSWITCH) cause names. Only a normal
 * clearing is a call that connected; causes that mean it never did are evidence of that; anything
 * else ends the call without saying whether it connected.
 */
export function normalizeVobizHangupCause(cause: string): { status: CarrierCallStatus; observation: CarrierLifecycleObservation } {
  const notAnswered = (status: CarrierCallStatus, code: string) => ({
    status,
    observation: { settlement: { kind: "not_answered" as const, code }, terminal: { connected: false, endedReason: code } },
  });
  switch (cause.toUpperCase()) {
    case "NORMAL_CLEARING":
    case "ALLOTTED_TIMEOUT":
      return {
        status: "completed",
        observation: { settlement: { kind: "inconclusive" }, terminal: { connected: true, endedReason: "carrier_completed" } },
      };
    case "USER_BUSY":
      return notAnswered("busy", "carrier_reported_busy");
    case "NO_ANSWER":
    case "NO_USER_RESPONSE":
    case "RECOVERY_ON_TIMER_EXPIRE":
      return notAnswered("no-answer", "carrier_reported_no_answer");
    case "ORIGINATOR_CANCEL":
      return notAnswered("canceled", "carrier_reported_canceled");
    case "CALL_REJECTED":
      return notAnswered("failed", "carrier_reported_rejected");
    case "UNALLOCATED_NUMBER":
    case "NO_ROUTE_DESTINATION":
    case "DESTINATION_OUT_OF_ORDER":
    case "INCOMPATIBLE_DESTINATION":
    case "NORMAL_TEMPORARY_FAILURE":
      return notAnswered("failed", "carrier_reported_failed");
    default:
      return {
        status: "other",
        observation: { settlement: { kind: "inconclusive" }, terminal: { connected: false, endedReason: "carrier_ended_unspecified" } },
      };
  }
}

export class VobizWebhookAdapter implements CarrierWebhookAdapter {
  readonly eventKinds = ["inbound_call", "voice_status"] as const;

  constructor(private readonly credentials: { authId: string; authToken: string }) {}

  authenticateAndNormalize(request: CarrierWebhookRequest): CarrierWebhookAuthenticationResult {
    if (request.form !== "form") return { kind: "rejected" };
    const signature = request.headers?.["x-vobiz-signature-v3"] ?? request.signature;
    const nonce = request.headers?.["x-vobiz-signature-v3-nonce"];
    if (!verifyVobizSignature({ authToken: this.credentials.authToken, url: request.canonicalUrl, signature, nonce })) {
      return { kind: "rejected" };
    }

    const params = request.params;
    const variant = request.variant ?? "";
    const identity = { source: "canonical_digest" as const, key: identityDigest(request.eventKind, variant, request.canonicalUrl, params) };
    const replayGuard: CarrierReplayGuard = {
      nonce: nonce!,
      requestDigest: requestDigest(request.eventKind, variant, request.canonicalUrl, params, signature!, nonce!),
    };
    const accountIdentifier = this.credentials.authId;
    const ignored = (): CarrierWebhookAuthenticationResult => ({ kind: "authenticated_ignored", identity, replayGuard });
    const evidence = (facts: CarrierEventEvidence["facts"]): CarrierEventEvidence => ({ identity, sequence: null, occurredAt: null, facts });
    const event = (params.Event ?? "").trim();

    // The <Dial> callback: the leg Vobiz placed into LiveKit, reported against the caller's call.
    if (variant === VOBIZ_DIAL_CALLBACK_VARIANT) {
      if (request.eventKind !== "voice_status") return { kind: "rejected" };
      const callerLeg = callId(params.DialALegUUID) ?? callId(params.CallUUID);
      if (!callerLeg) return { kind: "rejected" };
      let status: CarrierCallStatus;
      let observation: CarrierLifecycleObservation;
      if (event === "DialAnswer" || event === "DialConnected") {
        status = "in-progress";
        observation = { settlement: { kind: "answered" } };
      } else if (event === "DialHangup") {
        // Only the leg failing BEFORE it connected says anything about the caller's call; its
        // ordinary end is not the caller's (the caller's own hangup reports that).
        const leg = normalizeVobizHangupCause(params.DialBLegHangupCause ?? "");
        if (leg.observation.settlement.kind !== "not_answered") return ignored();
        ({ status, observation } = leg);
      } else {
        return ignored();
      }
      return {
        kind: "authenticated",
        replayGuard,
        evidence: evidence({ schemaVersion: 1, kind: "voice_status", status, durationSeconds: null, sipResponseCode: null, answeredBy: null }),
        event: { schemaVersion: 1, kind: "voice_status", provider: "vobiz", accountIdentifier, providerCallId: callerLeg, observation },
      };
    }

    const providerCallId = callId(params.CallUUID);
    if (!providerCallId) return { kind: "rejected" };

    // The caller's call ended: the hangup URL, or the answer URL, which Vobiz may also send it to.
    if (event === "Hangup" || (request.eventKind === "voice_status" && event === "")) {
      const { status, observation } = normalizeVobizHangupCause(params.HangupCause ?? "");
      return {
        kind: "authenticated",
        replayGuard,
        evidence: evidence({ schemaVersion: 1, kind: "voice_status", status, durationSeconds: null, sipResponseCode: null, answeredBy: null }),
        event: { schemaVersion: 1, kind: "voice_status", provider: "vobiz", accountIdentifier, providerCallId, observation },
      };
    }
    if (request.eventKind !== "inbound_call") return ignored();
    // Only the request for instructions is an inbound call; `Ring` and the rest are progress.
    if (event !== "" && event !== "StartApp") return ignored();
    // Vobiz also asks the answer URL about calls it places itself; only an inbound call is admitted.
    if ((params.Direction ?? "inbound") !== "inbound") return ignored();
    const to = vobizE164(params.To);
    if (!to) return { kind: "rejected" };
    return {
      kind: "authenticated",
      replayGuard,
      evidence: evidence({ schemaVersion: 1, kind: "inbound_call" }),
      event: {
        schemaVersion: 1, kind: "inbound_call", provider: "vobiz", accountIdentifier,
        providerCallId, to, from: vobizE164(params.From) ?? "",
      },
    };
  }
}
