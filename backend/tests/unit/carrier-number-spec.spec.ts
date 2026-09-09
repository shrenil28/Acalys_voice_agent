import { describe, expect, it } from "vitest";
import {
  TWILIO_CONNECTION_OVERRIDES, carrierNumberDesiredState, carrierNumberMismatches,
  carrierNumberRevision, type CarrierNumberObservation,
} from "../../src/modules/telephony/carrier-number-spec.js";

/**
 * What the carrier's record for an Acalys number must say.
 *
 * The failures guarded here are the quiet ones. A number pointing at a previous vendor never
 * reaches this deployment, so nothing logs and no error is raised -- the only symptom is a
 * phone that does not ring. A number with `voice_application_sid` set reads back with a
 * perfectly correct voice URL and still never calls it.
 */

const desired = carrierNumberDesiredState({
  publicBaseUrl: "https://api.acalys.test",
  phoneNumberId: "pn_abc",
});

const observed = (overrides: Partial<CarrierNumberObservation> = {}): CarrierNumberObservation => ({
  sid: "PN123",
  voiceUrl: desired.voiceUrl,
  voiceMethod: "POST",
  voiceFallbackUrl: "",
  voiceFallbackMethod: "POST",
  statusCallback: desired.statusCallback,
  statusCallbackMethod: "POST",
  voiceApplicationSid: "",
  trunkSid: "",
  ...overrides,
});

describe("the webhook configuration Acalys writes to a number", () => {
  it("points both webhooks at this deployment's public base URL", () => {
    expect(desired.voiceUrl).toContain("https://api.acalys.test/carrier/twilio/voice/pn_abc");
    expect(desired.statusCallback).toContain("https://api.acalys.test/carrier/twilio/status/pn_abc");
    expect(desired.voiceMethod).toBe("POST");
    expect(desired.statusCallbackMethod).toBe("POST");
  });

  it("tolerates a trailing slash on the configured base URL", () => {
    const trailing = carrierNumberDesiredState({
      publicBaseUrl: "https://api.acalys.test/",
      phoneNumberId: "pn_abc",
    });
    expect(trailing.voiceUrl).toBe(desired.voiceUrl);
  });

  it("asks the carrier to retry a 5xx, which the 503 semantics depend on", () => {
    /**
     * Twilio's connection overrides default to `rp=ct` -- retry on TCP connect failure only.
     * So an honest 503 from the readiness boundary is NOT retried by default, and the whole
     * point of answering 503 rather than refusing is that the carrier tries again once the
     * deployment recovers. Without this override that behaviour does not exist and a transient
     * outage drops calls instead of deferring them.
     */
    expect(TWILIO_CONNECTION_OVERRIDES).toContain("rp=5xx");
    expect(desired.voiceUrl.endsWith(TWILIO_CONNECTION_OVERRIDES)).toBe(true);
    expect(desired.statusCallback.endsWith(TWILIO_CONNECTION_OVERRIDES)).toBe(true);
  });

  it("sends the overrides as a fragment, which signature verification excludes", () => {
    // Twilio omits the fragment from the signature computation, and `CarrierWebhookService`
    // builds the URL it verifies from the base URL plus the route path with no fragment. If
    // the override were a query parameter instead, every signature would fail.
    expect(TWILIO_CONNECTION_OVERRIDES.startsWith("#")).toBe(true);
    expect(new URL(desired.voiceUrl).search).toBe("");
    expect(`${new URL(desired.voiceUrl).origin}${new URL(desired.voiceUrl).pathname}`)
      .toBe("https://api.acalys.test/carrier/twilio/voice/pn_abc");
  });

  it("leaves no fallback URL, because there is no safe thing to answer with", () => {
    // A fallback is asked for TwiML when the primary fails, and the only answer available at
    // that moment is one this deployment cannot carry -- the dead-air answer the telephony
    // boundary exists to make impossible. A fallback left pointing at a previous vendor would
    // hand them the call.
    expect(desired.voiceFallbackUrl).toBe("");
  });
});

describe("comparing it with what the carrier actually says", () => {
  it("accepts a number configured exactly as asked", () => {
    expect(carrierNumberMismatches(desired, observed())).toEqual([]);
  });

  it("accepts a method the carrier echoes in a different case", () => {
    expect(carrierNumberMismatches(desired, observed({ voiceMethod: "post" }))).toEqual([]);
  });

  it("reports a number still pointing at a previous vendor", () => {
    expect(carrierNumberMismatches(desired, observed({ voiceUrl: "https://old-vendor.example/voice" })))
      .toContain("voice_url");
  });

  it("reports a voice application, which silently overrides every voice URL", () => {
    // Twilio: "If a voice_application_sid is present, we ignore all of the voice urls." The
    // number would read back correct and never call us.
    expect(carrierNumberMismatches(desired, observed({ voiceApplicationSid: "AP123" })))
      .toContain("voice_application_overrides_url");
  });

  it("reports a trunk assignment, which overrides the voice URL the same way", () => {
    expect(carrierNumberMismatches(desired, observed({ trunkSid: "TK123" })))
      .toContain("trunk_overrides_url");
  });

  it("reports a fallback somebody else configured", () => {
    expect(carrierNumberMismatches(desired, observed({ voiceFallbackUrl: "https://old-vendor.example/fallback" })))
      .toContain("voice_fallback_url");
  });

  it("reports a missing status callback, which is what settles whether a call answered", () => {
    expect(carrierNumberMismatches(desired, observed({ statusCallback: "" })))
      .toContain("status_callback");
  });
});

describe("the revision that decides whether a number is converged", () => {
  it("changes when the deployment's public base URL changes", () => {
    // A deployment that moved has numbers still marked ready against the OLD webhook, and the
    // carrier is now calling an address this deployment no longer claims.
    const moved = carrierNumberDesiredState({
      publicBaseUrl: "https://api.acalys.example",
      phoneNumberId: "pn_abc",
    });
    expect(carrierNumberRevision(moved)).not.toBe(carrierNumberRevision(desired));
  });

  it("differs per number, so one number's success cannot vouch for another's", () => {
    const other = carrierNumberDesiredState({
      publicBaseUrl: "https://api.acalys.test",
      phoneNumberId: "pn_other",
    });
    expect(carrierNumberRevision(other)).not.toBe(carrierNumberRevision(desired));
  });

  it("is stable for the same desired shape", () => {
    expect(carrierNumberRevision(desired)).toBe(carrierNumberRevision(carrierNumberDesiredState({
      publicBaseUrl: "https://api.acalys.test",
      phoneNumberId: "pn_abc",
    })));
  });
});
