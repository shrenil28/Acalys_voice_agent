import { describe, expect, it } from "vitest";
import {
  classifyTwilioAccountProbe,
  classifyTwilioCredentialProbeStatus,
} from "../../src/modules/telephony/providers/twilio/twilio-credential-validation.adapter.js";

describe("Twilio credential probe classification", () => {
  it("treats only an authentication refusal as authoritative", () => {
    expect(classifyTwilioCredentialProbeStatus(401)).toEqual({
      outcome: "rejected", failureCode: "provider_rejected_credentials",
    });
    expect(classifyTwilioCredentialProbeStatus(403)).toEqual({
      outcome: "inconclusive", failureCode: "provider_permission_denied",
    });
  });

  it("keeps rate limits, outages, and unknown transport failures inconclusive", () => {
    expect(classifyTwilioCredentialProbeStatus(429)).toEqual({
      outcome: "inconclusive", failureCode: "provider_rate_limited",
    });
    expect(classifyTwilioCredentialProbeStatus(503)).toEqual({
      outcome: "inconclusive", failureCode: "provider_unavailable",
    });
    expect(classifyTwilioCredentialProbeStatus(undefined)).toEqual({
      outcome: "inconclusive", failureCode: "provider_unreachable",
    });
    // Error messages are intentionally irrelevant to classification.
    expect(classifyTwilioCredentialProbeStatus("invalid token carrier-secret")).toEqual({
      outcome: "inconclusive", failureCode: "provider_unreachable",
    });
  });

  it("verifies only the expected active account", () => {
    const sid = `AC${"a".repeat(32)}`;
    expect(classifyTwilioAccountProbe({ sid, status: "active" }, sid)).toEqual({ outcome: "valid" });
    for (const status of ["suspended", "closed"]) {
      expect(classifyTwilioAccountProbe({ sid, status }, sid)).toEqual({
        outcome: "rejected", failureCode: "provider_account_inactive",
      });
    }
    expect(classifyTwilioAccountProbe({ sid, status: "mystery" }, sid)).toEqual({
      outcome: "inconclusive", failureCode: "provider_unexpected_response",
    });
    expect(classifyTwilioAccountProbe({ sid: `AC${"b".repeat(32)}`, status: "active" }, sid)).toEqual({
      outcome: "rejected", failureCode: "provider_account_mismatch",
    });
  });
});
