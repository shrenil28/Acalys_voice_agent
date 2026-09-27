import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { twilioSignatureBase } from "../../src/modules/calls/inbound/twilio-inbound.adapter.js";
import {
  normalizeTwilioVoiceStatus,
  twilioCanonicalDigest,
  twilioEventEvidence,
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
    expect(adapter.authenticateAndNormalize({ form: "form",
      eventKind: "inbound_call",
      canonicalUrl: URL,
      signature: sign(params),
      params,
    })).toEqual({
      kind: "authenticated",
      // Facts carry no number: the ledger never holds who called whom.
      evidence: {
        identity: { source: "canonical_digest", key: twilioCanonicalDigest("inbound_call", URL, params) },
        sequence: null,
        occurredAt: null,
        facts: { schemaVersion: 1, kind: "inbound_call" },
      },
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
    expect(adapter.authenticateAndNormalize({ form: "form",
      eventKind: "inbound_call", canonicalUrl: URL,
      signature: "forged", params: complete,
    })).toEqual({ kind: "rejected" });

    for (const missing of ["AccountSid", "CallSid", "To"] as const) {
      const params = { ...complete };
      delete params[missing];
      expect(adapter.authenticateAndNormalize({ form: "form",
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
    expect(adapter.authenticateAndNormalize({ form: "form",
      eventKind: "voice_status", canonicalUrl: url,
      signature: sign(params, url), params,
    })).toEqual({
      kind: "authenticated",
      evidence: {
        identity: { source: "canonical_digest", key: twilioCanonicalDigest("voice_status", url, params) },
        sequence: null,
        occurredAt: null,
        facts: {
          schemaVersion: 1, kind: "voice_status", status: "completed", durationSeconds: 14,
          sipResponseCode: 200, answeredBy: null,
        },
      },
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

  describe("ledger evidence", () => {
    const url = "https://carrier.acalys.test/carrier/twilio/status/pn_contract";
    const params = {
      AccountSid: credentials.accountSid, CallSid: "CA789", CallStatus: "completed", CallDuration: "31",
      SipResponseCode: "200", SequenceNumber: "3", Timestamp: "Mon, 16 Aug 2010 03:45:01 +0000",
      AnsweredBy: "machine_end_beep", To: "+14155550100", From: "+14155550999", CallerName: "Ada Lovelace",
    };

    it("identifies an event by what was signed, the same for every redelivery and for nothing else", () => {
      const key = twilioCanonicalDigest("voice_status", url, params);
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      // Order of arrival is not identity.
      const reordered = Object.fromEntries(Object.entries(params).reverse());
      expect(twilioCanonicalDigest("voice_status", url, reordered)).toBe(key);
      expect(twilioCanonicalDigest("voice_status", url, { ...params, SequenceNumber: "4" })).not.toBe(key);
      expect(twilioCanonicalDigest("inbound_call", url, params)).not.toBe(key);
      expect(twilioCanonicalDigest("voice_status", url.replace("pn_contract", "pn_other"), params)).not.toBe(key);
      // The signature base concatenates key+value bare; the digest must not let these collide.
      expect(twilioCanonicalDigest("voice_status", url, { AB: "C" }))
        .not.toBe(twilioCanonicalDigest("voice_status", url, { A: "BC" }));
    });

    it("keeps the provider's ordering and closed-vocabulary facts, and never a number or name", () => {
      const evidence = twilioEventEvidence("voice_status", url, params);
      expect(evidence).toMatchObject({
        sequence: 3,
        occurredAt: new Date("2010-08-16T03:45:01.000Z"),
        facts: {
          schemaVersion: 1, kind: "voice_status", status: "completed", durationSeconds: 31,
          sipResponseCode: 200, answeredBy: "machine_end_beep",
        },
      });
      const serialized = JSON.stringify(evidence.facts);
      for (const secret of ["+1415", "Ada", credentials.accountSid, "CA789"]) expect(serialized).not.toContain(secret);
    });

    it("reduces anything outside the vocabulary to nothing rather than storing it", () => {
      const evidence = twilioEventEvidence("voice_status", url, {
        ...params, CallStatus: "<script>", AnsweredBy: "robot", SipResponseCode: "99999",
        CallDuration: "-4", SequenceNumber: "1e3", Timestamp: "yesterday",
      });
      expect(evidence).toMatchObject({
        sequence: null,
        occurredAt: null,
        facts: { status: "other", durationSeconds: null, sipResponseCode: null, answeredBy: null },
      });
    });
  });
});
