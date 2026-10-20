import { createHash } from "node:crypto";

/**
 * What a carrier's record for one Acalys number must say.
 *
 * Acalys owning the LiveKit side proves nothing about reachability. A number whose voice
 * webhook still names a previous vendor never reaches this deployment at all, and a number
 * whose `voice_application_sid` or `trunk_sid` is set does not reach it either -- Twilio
 * documents both as overriding the voice URL entirely. Those two are the reason this desired
 * state names fields it wants EMPTY as well as fields it wants set: a configuration that is
 * correct in what it says and wrong in what it leaves behind is still a call we never see.
 */

/**
 * Twilio's retry behaviour is opt-in, and the 503 path depends on it.
 *
 * Connection overrides default to `rp=ct` -- retry on TCP connect failure only -- so an
 * honest 503 from the readiness boundary is NOT retried by default. The whole point of
 * answering 503 rather than a refusal is that the carrier tries again once the deployment
 * recovers, so this override is not a tuning preference: without it the semantics PR #35 built
 * do not exist, and a transient outage silently drops calls instead of deferring them.
 *
 * Sent as a URL FRAGMENT, which is safe for signature verification: Twilio excludes the
 * fragment from the signature computation, and `CarrierWebhookService` builds the URL it
 * verifies from `TELEPHONY_PUBLIC_BASE_URL` plus the route path, with no fragment either.
 */
export const TWILIO_CONNECTION_OVERRIDES = "#rp=5xx,ct,rt&rc=2&ct=5000&rt=15000";

export type CarrierNumberDesiredState = {
  readonly voiceUrl: string;
  readonly voiceMethod: "POST";
  /**
   * Deliberately empty.
   *
   * A fallback URL is asked for TwiML when the primary fails, and the only TwiML this system
   * could offer at that moment is an answer it cannot carry -- the dead-air answer the
   * telephony boundary exists to make impossible. Worse, a fallback left pointing at whatever
   * a previous vendor configured would hand the call to them. Empty is a decision.
   */
  readonly voiceFallbackUrl: "";
  readonly voiceFallbackMethod: "POST";
  readonly statusCallback: string;
  readonly statusCallbackMethod: "POST";
  /** Must be empty: Twilio ignores every voice URL when either is set. */
  readonly voiceApplicationSid: "";
  readonly trunkSid: "";
  /**
   * Where the number's inbound TEXTS go (T7 4a). Present only when Acalys must set it: SMS
   * turned on (Acalys' route), or turned off/released while Acalys' route is still there ("").
   * Absent means "not Acalys' to touch": a number imported for voice keeps whatever handles its
   * texts today, and a previous vendor's SMS route is never overwritten or cleared.
   */
  readonly smsUrl?: string;
};

/** Acalys' inbound SMS route for a number. */
export function carrierNumberSmsUrl(publicBaseUrl: string, phoneNumberId: string): string {
  return `${publicBaseUrl.replace(/\/+$/, "")}/carrier/twilio/sms/${phoneNumberId}`;
}

export function carrierNumberDesiredState(input: {
  publicBaseUrl: string;
  phoneNumberId: string;
  /** SMS turned on for the number: its texts are Acalys' too. */
  smsEnabled?: boolean;
}): CarrierNumberDesiredState {
  const base = input.publicBaseUrl.replace(/\/+$/, "");
  return {
    ...(input.smsEnabled ? { smsUrl: carrierNumberSmsUrl(base, input.phoneNumberId) } : {}),
    voiceUrl: `${base}/carrier/twilio/voice/${input.phoneNumberId}${TWILIO_CONNECTION_OVERRIDES}`,
    voiceMethod: "POST",
    voiceFallbackUrl: "",
    voiceFallbackMethod: "POST",
    statusCallback: `${base}/carrier/twilio/status/${input.phoneNumberId}${TWILIO_CONNECTION_OVERRIDES}`,
    statusCallbackMethod: "POST",
    voiceApplicationSid: "",
    trunkSid: "",
  };
}

/**
 * A number detached from Acalys without releasing the customer's carrier-owned asset.
 *
 * Every routing authority is cleared explicitly. Keeping the HTTP methods at their provider
 * defaults avoids inventing an invalid empty enum value; with no URL, application, or trunk,
 * there is nowhere for an inbound call to be delivered.
 */
export function carrierNumberReleasedState(): CarrierNumberDesiredState {
  return {
    voiceUrl: "",
    voiceMethod: "POST",
    voiceFallbackUrl: "",
    voiceFallbackMethod: "POST",
    statusCallback: "",
    statusCallbackMethod: "POST",
    voiceApplicationSid: "",
    trunkSid: "",
  };
}

export function carrierNumberRevision(desired: CarrierNumberDesiredState): string {
  const canonical = JSON.stringify([
    "carrier-number-config.v1",
    desired.voiceUrl,
    desired.voiceMethod,
    desired.voiceFallbackUrl,
    desired.voiceFallbackMethod,
    desired.statusCallback,
    desired.statusCallbackMethod,
    desired.voiceApplicationSid,
    desired.trunkSid,
    // `smsUrl` is deliberately NOT part of the revision. The revision is what inbound VOICE
    // readiness is judged by, and texts must never make a number's calls not-ready. SMS routing
    // has its own evidence (`phone_numbers.carrier_owned_sms_url`).
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** What the carrier says the number is configured as. */
export type CarrierNumberObservation = {
  readonly sid: string;
  readonly voiceUrl: string;
  readonly voiceMethod: string;
  readonly voiceFallbackUrl: string;
  readonly voiceFallbackMethod: string;
  readonly statusCallback: string;
  readonly statusCallbackMethod: string;
  readonly voiceApplicationSid: string;
  readonly trunkSid: string;
  /** Twilio's SmsUrl. Optional: only an adapter that reads texts' routing reports it. */
  readonly smsUrl?: string;
};

export type CarrierNumberMismatch =
  | "voice_url"
  | "voice_method"
  | "voice_fallback_url"
  | "voice_fallback_method"
  | "status_callback"
  | "status_callback_method"
  | "voice_application_overrides_url"
  | "trunk_overrides_url"
  | "sms_url";

export function carrierNumberMismatches(
  desired: CarrierNumberDesiredState,
  observed: CarrierNumberObservation,
): CarrierNumberMismatch[] {
  const problems: CarrierNumberMismatch[] = [];
  if (observed.voiceUrl !== desired.voiceUrl) problems.push("voice_url");
  if (observed.voiceMethod.toUpperCase() !== desired.voiceMethod) problems.push("voice_method");
  if (observed.voiceFallbackUrl !== desired.voiceFallbackUrl) problems.push("voice_fallback_url");
  if (observed.voiceFallbackMethod.toUpperCase() !== desired.voiceFallbackMethod) {
    problems.push("voice_fallback_method");
  }
  if (observed.statusCallback !== desired.statusCallback) problems.push("status_callback");
  if (observed.statusCallbackMethod.toUpperCase() !== desired.statusCallbackMethod) {
    problems.push("status_callback_method");
  }
  // Named for their CONSEQUENCE rather than for the field. A number with either of these set
  // reads back with a perfectly correct voice URL and still never calls it.
  if (observed.voiceApplicationSid !== "") problems.push("voice_application_overrides_url");
  if (observed.trunkSid !== "") problems.push("trunk_overrides_url");
  if (desired.smsUrl !== undefined && (observed.smsUrl ?? "") !== desired.smsUrl) problems.push("sms_url");
  return problems;
}
