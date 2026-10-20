import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  normalizePlivoHangup,
  PLIVO_DIAL_CALLBACK_VARIANT,
  PlivoWebhookAdapter,
  plivoSignatureBase,
  verifyPlivoSignature,
} from "../../src/modules/telephony/providers/plivo/plivo-webhook.adapter.js";
import { carrierWebhookAdapterFactory } from "../../src/modules/telephony/providers/telephony-provider-adapters.js";

const url = "https://carrier.acalys.test/carrier/plivo/answer/tcapp_fixture";
const params = {
  CallUUID: "8f2a-11", From: "919812345678", To: "918012345678", Direction: "inbound", CallStatus: "ringing", Event: "StartApp",
};
const nonce = "12345678901234567890";
const token = "MzFiNjQ0NzQtZTM3Zi00ZGQ";
const credentials = { authId: "MA2025RK4E639VJFZAGV", authToken: token };
const adapter = new PlivoWebhookAdapter(credentials);

function sign(body: Record<string, string>, at = url, key = token) {
  return createHmac("sha256", key).update(plivoSignatureBase(at, body, nonce)).digest("base64");
}

function request(body: Record<string, string>, options: { eventKind?: "inbound_call" | "voice_status"; variant?: string; at?: string; signature?: string } = {}) {
  const at = options.at ?? url;
  return {
    form: "form" as const,
    eventKind: options.eventKind ?? "inbound_call" as const,
    canonicalUrl: at,
    signature: options.signature ?? sign(body, at),
    params: body,
    headers: { "x-plivo-signature-v3-nonce": nonce },
    ...(options.variant ? { variant: options.variant } : {}),
  };
}

describe("Plivo V3 signatures", () => {
  it("signs exactly what Plivo's own implementation signs (reference vector)", () => {
    // Computed independently with Dograh's Python port of Plivo's SDK algorithm.
    expect(plivoSignatureBase(url, params, nonce)).toBe(
      "https://carrier.acalys.test/carrier/plivo/answer/tcapp_fixture?CallStatusringingCallUUID8f2a-11DirectioninboundEventStartAppFrom919812345678To918012345678.12345678901234567890",
    );
    expect(plivoSignatureBase(url, {}, nonce)).toBe("https://carrier.acalys.test/carrier/plivo/answer/tcapp_fixture.12345678901234567890");
    expect(verifyPlivoSignature({
      authToken: token, url, params, nonce, signature: "FjTIsWGTUyggY/v/2bUhRW9+oz8W+tZD5vQszVzv5pg=",
    })).toBe(true);
  });

  it("accepts any one of several comma-separated signatures, and nothing tampered", () => {
    const good = sign(params);
    const other = sign(params, url, "another-token-entirely");
    expect(verifyPlivoSignature({ authToken: token, url, params, nonce, signature: `${other}, ${good}` })).toBe(true);
    expect(verifyPlivoSignature({ authToken: token, url, params: { ...params, To: "918012345679" }, nonce, signature: good })).toBe(false);
    expect(verifyPlivoSignature({ authToken: token, url: `${url}x`, params, nonce, signature: good })).toBe(false);
    expect(verifyPlivoSignature({ authToken: token, url, params, nonce: "other", signature: good })).toBe(false);
    expect(verifyPlivoSignature({ authToken: token, url, params, nonce: undefined, signature: good })).toBe(false);
    expect(verifyPlivoSignature({ authToken: token, url, params, nonce, signature: undefined })).toBe(false);
  });
});

describe("the Plivo webhook adapter", () => {
  it("reads an inbound call, in E.164, only after the signature holds", () => {
    expect(adapter.authenticateAndNormalize(request(params))).toMatchObject({
      kind: "authenticated",
      evidence: { identity: { source: "canonical_digest" }, facts: { kind: "inbound_call" } },
      event: {
        kind: "inbound_call", provider: "plivo", accountIdentifier: credentials.authId,
        providerCallId: "8f2a-11", to: "+918012345678", from: "+919812345678",
      },
    });
    expect(adapter.authenticateAndNormalize(request(params, { signature: sign(params, url, "wrong") }))).toEqual({ kind: "rejected" });
    expect(adapter.authenticateAndNormalize({ form: "signed_body", rawBody: Buffer.from(""), headers: {}, receivedAt: new Date() }))
      .toEqual({ kind: "rejected" });
    // A call Plivo placed itself is not an inbound call to admit.
    expect(adapter.authenticateAndNormalize(request({ ...params, Direction: "outbound" }))).toMatchObject({ kind: "authenticated_ignored" });
  });

  it("settles from the hangup URL by what the call billed", () => {
    const hangup = (body: Record<string, string>) =>
      adapter.authenticateAndNormalize(request(body, { eventKind: "voice_status", at: `${url}/hangup` }));
    expect(hangup({ CallUUID: "8f2a-11", CallStatus: "completed", Duration: "65", BillDuration: "60", HangupCauseCode: "4000" })).toMatchObject({
      event: { kind: "voice_status", providerCallId: "8f2a-11", observation: { settlement: { kind: "answered" }, terminal: { connected: true } } },
      evidence: { facts: { status: "completed", durationSeconds: 65, sipResponseCode: null } },
    });
    expect(hangup({ CallUUID: "8f2a-11", CallStatus: "busy" })).toMatchObject({
      event: { observation: { settlement: { kind: "not_answered", code: "carrier_reported_busy" } } },
    });
    expect(normalizePlivoHangup("completed", 0).observation.settlement).toEqual({ kind: "not_answered", code: "carrier_completed_without_connecting" });
    expect(normalizePlivoHangup("timeout", null).status).toBe("no-answer");
    expect(normalizePlivoHangup("mystery", 10).observation).toEqual({ settlement: { kind: "inconclusive" } });
  });

  it("credits the caller's call with the leg into LiveKit answering, or failing unanswered", () => {
    const dial = (body: Record<string, string>) => adapter.authenticateAndNormalize(request(body, {
      eventKind: "voice_status", variant: PLIVO_DIAL_CALLBACK_VARIANT, at: `${url}/dial`,
    }));
    expect(dial({ DialAction: "answer", DialALegUUID: "a-leg", DialBLegUUID: "b-leg" })).toMatchObject({
      event: { providerCallId: "a-leg", observation: { settlement: { kind: "answered" } } },
    });
    expect(dial({ DialAction: "hangup", DialALegUUID: "a-leg", DialBLegUUID: "" })).toMatchObject({
      event: { providerCallId: "a-leg", observation: { settlement: { kind: "not_answered" }, terminal: { connected: false } } },
    });
    // The leg ending after it connected is not the caller's end: the hangup URL reports that.
    expect(dial({ DialAction: "hangup", DialALegUUID: "a-leg", DialBLegUUID: "b-leg" })).toMatchObject({ kind: "authenticated_ignored" });
    expect(dial({ DialAction: "digits", DialALegUUID: "a-leg" })).toMatchObject({ kind: "authenticated_ignored" });
  });

  it("is the registry's adapter for Plivo", () => {
    expect(carrierWebhookAdapterFactory("plivo")?.(credentials).eventKinds).toEqual(["inbound_call", "voice_status"]);
  });
});
