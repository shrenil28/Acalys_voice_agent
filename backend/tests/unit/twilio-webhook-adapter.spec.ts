import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { twilioSignatureBase } from "../../src/modules/calls/inbound/twilio-inbound.adapter.js";
import {
  normalizeTwilioVoiceStatus,
  TwilioWebhookAdapter,
} from "../../src/modules/telephony/providers/twilio/twilio-webhook.adapter.js";

const URL = "https://carrier.acalys.test/carrier/twilio/voice/pn_contract";
const credentials = {
  accountSid: `AC${"1".repeat(32)}`,
  authToken: "normalized-webhook-secret",
};
const sign = (params: Record<string, string>, url = URL) => createHmac("sha1", credentials.authToken)
  .update(Buffer.from(twilioSignatureBase(url, params), "utf8"))
  .digest("base64");

describe("Twilio normalized webhook adapter", () => {
  const adapter = new TwilioWebhookAdapter(credentials);

  it("authenticates the complete body and returns only the versioned inbound contract", () => {
    const params = {
      AccountSid: credentials.accountSid,
      CallSid: "CA123",
      To: "+14155550100",
      From: "+14155550999",
      FutureCarrierField: "covered-by-signature-but-not-forwarded",
    };
    expect(adapter.authenticateAndNormalize({
      eventKind: "inbound_call",
      canonicalUrl: URL,
      signature: sign(params),
      params,
    })).toEqual({
      kind: "authenticated",
      event: {
        schemaVersion: 1,
        kind: "inbound_call",
        provider: "twilio",
        accountIdentifier: credentials.accountSid,
        providerCallId: "CA123",
        to: "+14155550100",
        from: "+14155550999",
      },
    });
  });

  it("rejects before producing an event when signature or required identity is invalid", () => {
    const complete: Record<string, string> = {
      AccountSid: credentials.accountSid, CallSid: "CA123", To: "+14155550100",
    };
    expect(adapter.authenticateAndNormalize({
      eventKind: "inbound_call", canonicalUrl: URL,
      signature: "forged", params: complete,
    })).toEqual({ kind: "rejected" });

    for (const missing of ["AccountSid", "CallSid", "To"] as const) {
      const params = { ...complete };
      delete params[missing];
      expect(adapter.authenticateAndNormalize({
        eventKind: "inbound_call", canonicalUrl: URL,
        signature: sign(params), params,
      }), missing).toEqual({ kind: "rejected" });
    }
  });

  it("normalizes status callbacks without exposing provider parameters", () => {
    const url = "https://carrier.acalys.test/carrier/twilio/status/pn_contract";
    const params = {
      AccountSid: credentials.accountSid,
      CallSid: "CA456",
      CallStatus: "completed",
      CallDuration: "14",
      SipResponseCode: "200",
    };
    expect(adapter.authenticateAndNormalize({
      eventKind: "voice_status", canonicalUrl: url,
      signature: sign(params, url), params,
    })).toEqual({
      kind: "authenticated",
      event: {
        schemaVersion: 1,
        kind: "voice_status",
        provider: "twilio",
        accountIdentifier: credentials.accountSid,
        providerCallId: "CA456",
        observation: {
          settlement: { kind: "answered" },
          terminal: { connected: true, endedReason: "carrier_completed" },
        },
      },
    });
  });

  it("never guesses from unknown status or malformed duration", () => {
    expect(normalizeTwilioVoiceStatus("future-status", 12)).toEqual({
      settlement: { kind: "inconclusive" },
    });
    expect(normalizeTwilioVoiceStatus("completed", null)).toEqual({
      settlement: { kind: "inconclusive" },
    });
    expect(normalizeTwilioVoiceStatus("completed", 0)).toEqual({
      settlement: { kind: "not_answered", code: "carrier_completed_without_connecting" },
      terminal: { connected: false, endedReason: "carrier_completed_without_connecting" },
    });
  });
});
