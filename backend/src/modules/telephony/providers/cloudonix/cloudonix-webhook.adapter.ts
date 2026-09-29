import { createHash } from "node:crypto";
import type {
  CarrierCallStatus,
  CarrierEventEvidence,
  CarrierLifecycleObservation,
  CarrierWebhookAdapter,
  CarrierWebhookAuthenticationResult,
  CarrierWebhookRequest,
} from "../carrier-webhook-adapter.js";
import type { CloudonixCredentials } from "./cloudonix-credentials.js";
import { cloudonixDigits, type CloudonixSessionLookup } from "./cloudonix-sessions.js";

/** The `<Dial action>` callback: the leg Cloudonix placed into LiveKit, reported against the call. */
export const CLOUDONIX_DIAL_ACTION_VARIANT = "dial_action";

const TOKEN_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export type CloudonixSessionSource = { session(token: string): Promise<CloudonixSessionLookup> };

/** A URL compared as Cloudonix may echo it: no trailing slash, case-insensitive scheme and host. */
export function sameApplicationUrl(left: string, right: string): boolean {
  const normalize = (value: string) => {
    try {
      const url = new URL(value);
      return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, "")}${url.search}`;
    } catch {
      return null;
    }
  };
  const a = normalize(left);
  return a !== null && a === normalize(right);
}

/**
 * The outcome of the leg into LiveKit, from `DialCallStatus`. `completed` means it connected and
 * has now ended -- the caller's call with it, since nothing follows the `<Dial>`. The rest never
 * connected. Anything else says nothing.
 */
export function normalizeCloudonixDialStatus(value: string): { status: CarrierCallStatus; observation: CarrierLifecycleObservation } | null {
  const notAnswered = (status: CarrierCallStatus, code: string) => ({
    status,
    observation: { settlement: { kind: "not_answered" as const, code }, terminal: { connected: false, endedReason: code } },
  });
  switch (value.trim().toLowerCase()) {
    case "completed":
      return {
        status: "completed",
        observation: { settlement: { kind: "answered" }, terminal: { connected: true, endedReason: "carrier_completed" } },
      };
    case "busy":
      return notAnswered("busy", "carrier_reported_busy");
    case "no-answer":
      return notAnswered("no-answer", "carrier_reported_no_answer");
    case "canceled":
      return notAnswered("canceled", "carrier_reported_canceled");
    case "failed":
      return notAnswered("failed", "carrier_reported_failed");
    default:
      return null;
  }
}

/**
 * Cloudonix's voice application requests, which carry no signature.
 *
 * The only thing that makes one believable is Cloudonix's own record, read with this account's
 * key: the session the request names must exist on this domain and be executing THIS request's
 * application URL -- Acalys' own application, so a session the customer runs elsewhere, or a
 * token for a call on another domain, proves nothing here. The answer additionally requires the
 * session to be live, inbound, and to and from the numbers the request claims.
 *
 * The `X-CX-APIKey` header Cloudonix adds is not used: which key it carries is not documented,
 * and a shared secret replayed from one request would authenticate the next. A session token is
 * specific to one call, and the lookup proves it is real.
 *
 * Cloudonix being unreachable is thrown, not refused, so the route answers "try again".
 */
export class CloudonixWebhookAdapter implements CarrierWebhookAdapter {
  readonly eventKinds = ["inbound_call", "voice_status"] as const;

  constructor(
    private readonly credentials: CloudonixCredentials,
    private readonly sessions: CloudonixSessionSource,
  ) {}

  async authenticateAndNormalize(request: CarrierWebhookRequest): Promise<CarrierWebhookAuthenticationResult> {
    if (request.form !== "api_confirmed") return { kind: "rejected" };
    const params = request.params;
    const token = params.Session ?? request.headers["x-cx-session"] ?? "";
    if (!TOKEN_PATTERN.test(token)) return { kind: "rejected" };
    // The header, where present, must name the same session as the body.
    const headerSession = request.headers["x-cx-session"];
    if (headerSession !== undefined && headerSession !== token) return { kind: "rejected" };
    const claimedDomain = (params.Domain ?? request.headers["x-cx-domain"] ?? "").toLowerCase();
    if (claimedDomain !== this.credentials.domain) return { kind: "rejected" };

    const lookup = await this.sessions.session(token);
    if (lookup.kind === "absent") return { kind: "rejected" };
    const session = lookup.session;
    if (session.domain !== this.credentials.domain || !sameApplicationUrl(session.url, request.applicationUrl)) {
      return { kind: "rejected" };
    }

    const variant = request.variant ?? "";
    const identity = { source: "canonical_digest" as const, key: identityDigest(request.eventKind, variant, token, params) };
    const evidence = (facts: CarrierEventEvidence["facts"]): CarrierEventEvidence => ({ identity, sequence: null, occurredAt: null, facts });
    const accountIdentifier = this.credentials.domain;

    if (variant === CLOUDONIX_DIAL_ACTION_VARIANT) {
      if (request.eventKind !== "voice_status") return { kind: "rejected" };
      const outcome = normalizeCloudonixDialStatus(params.DialCallStatus ?? "");
      if (!outcome) return { kind: "authenticated_ignored", identity };
      const duration = Number(params.DialCallDuration);
      return {
        kind: "authenticated",
        evidence: evidence({
          schemaVersion: 1, kind: "voice_status", status: outcome.status,
          durationSeconds: Number.isInteger(duration) && duration >= 0 && duration < 1_000_000 ? duration : null,
          sipResponseCode: null, answeredBy: null,
        }),
        event: {
          schemaVersion: 1, kind: "voice_status", provider: "cloudonix", accountIdentifier, providerCallId: token,
          observation: outcome.observation,
        },
      };
    }

    if (request.eventKind !== "inbound_call") return { kind: "rejected" };
    // Only a call arriving on a number (`inbound`, from the border) is admitted here; a call a
    // subscriber or the API placed is somebody else's call running this application.
    if ((params.Direction ?? "").toLowerCase() !== "inbound" || session.direction !== "inbound") {
      return { kind: "authenticated_ignored", identity };
    }
    // Gone already (the caller hung up while we were asked): not a call to decide.
    if (!session.live) return { kind: "authenticated_ignored", identity };
    const to = cloudonixDigits(params.To);
    const from = cloudonixDigits(params.From);
    if (!/^[1-9][0-9]{6,14}$/.test(to) || to !== session.destination) return { kind: "rejected" };
    if (from !== "" && session.callerId !== "" && from !== session.callerId) return { kind: "rejected" };
    return {
      kind: "authenticated",
      evidence: evidence({ schemaVersion: 1, kind: "inbound_call" }),
      event: {
        schemaVersion: 1, kind: "inbound_call", provider: "cloudonix", accountIdentifier, providerCallId: token,
        to: `+${to}`,
        from: /^[1-9][0-9]{6,14}$/.test(from) ? `+${from}` : "",
      },
    };
  }
}

function identityDigest(eventKind: string, variant: string, token: string, params: Readonly<Record<string, string>>): string {
  const pairs = Object.keys(params).sort().map((key) => [key, params[key]!]);
  return createHash("sha256").update(JSON.stringify(["cloudonix", eventKind, variant, token, pairs]), "utf8").digest("hex");
}
