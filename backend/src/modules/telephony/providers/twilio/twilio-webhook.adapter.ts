/**
 * `twilio` is CommonJS. Default import plus destructuring works in both Vitest and native ESM.
 */
import twilioSdk from "twilio";
import type {
  CarrierLifecycleObservation,
  CarrierWebhookAdapter,
  CarrierWebhookAuthenticationResult,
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

/** Signature verification and parsing are one boundary: no unauthenticated body becomes data. */
export class TwilioWebhookAdapter implements CarrierWebhookAdapter {
  readonly eventKinds = ["inbound_call", "voice_status"] as const;

  constructor(private readonly credentials: TwilioCredentials) {}

  authenticateAndNormalize(input: Parameters<CarrierWebhookAdapter["authenticateAndNormalize"]>[0]): CarrierWebhookAuthenticationResult {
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

    if (input.eventKind === "inbound_call") {
      const to = input.params.To ?? "";
      if (to === "") return { kind: "rejected" };
      return {
        kind: "authenticated",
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
