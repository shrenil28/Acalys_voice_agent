import { describe, expect, it } from "vitest";
import {
  normalizeTransferNumber, normalizeTransferSipUri, resolveTransferDestination, type StoredTransferDestination,
} from "../../src/modules/telephony/transfer/transfer-destination.js";
import { referTargetMatches } from "../../src/modules/telephony/transfer/call-transfer.service.js";
import { twilioAnswerDocument, twilioTransferDocument } from "../../src/modules/calls/inbound/twilio-inbound.adapter.js";

function stored(overrides: Partial<StoredTransferDestination> = {}, plan: Partial<StoredTransferDestination["transferPlan"]> = {}): StoredTransferDestination {
  return {
    id: "dest-1", kind: "phone", phoneNumber: "+14155550100", enforceE164: true, extension: "", callerId: "",
    sipUri: "", messageToCustomer: "Connecting you now.", description: "Sales team",
    transferPlan: { mode: "blind-transfer", sipVerb: "refer", fallbackMessage: "", endCallIfTransferFails: true, ...plan },
    ...overrides,
  };
}

describe("transfer destinations", () => {
  it("resolves a phone destination to what the runtime acts on", () => {
    expect(resolveTransferDestination(stored(), 0)).toEqual({
      id: "dest-1", kind: "phone", target: "+14155550100", extension: "", callerId: null,
      messageToCustomer: "Connecting you now.", description: "Sales team",
      mode: "blind-transfer", verb: "refer", fallbackMessage: "", endCallIfTransferFails: true, briefing: "",
    });
  });

  it("resolves a warm destination with its briefing, and only over dial", () => {
    expect(resolveTransferDestination(stored({}, { mode: "warm-transfer", sipVerb: "dial", message: " Caller {{name}} needs help. " }), 0))
      .toMatchObject({ mode: "warm-transfer", verb: "dial", briefing: "Caller {{name}} needs help." });
    expect(resolveTransferDestination(stored({}, { mode: "warm-transfer-with-summary", sipVerb: "refer" }), 0))
      .toBe("transfer_warm_requires_dial");
  });

  it("normalises a national NANP number only when E.164 is not enforced", () => {
    expect(normalizeTransferNumber("(415) 555-0100", false)).toBe("+14155550100");
    expect(normalizeTransferNumber("1 415 555 0100", false)).toBe("+14155550100");
    expect(normalizeTransferNumber("(415) 555-0100", true)).toBeNull();
    expect(normalizeTransferNumber("0207 123 4567", false)).toBeNull();
  });

  it.each([
    [{ phoneNumber: "not a number" }, {}, "transfer_destination_invalid_number"],
    [{ phoneNumber: "+19005550100" }, {}, "transfer_destination_blocked_range"],
    [{ phoneNumber: "+8821234567" }, {}, "transfer_destination_blocked_range"],
    [{ extension: "12a" }, { sipVerb: "dial" }, "transfer_destination_invalid_extension"],
    [{ extension: "123" }, { sipVerb: "refer" }, "transfer_extension_requires_dial"],
    [{ callerId: "anonymous" }, {}, "transfer_destination_invalid_caller_id"],
    [{}, { sipVerb: "bye" }, "transfer_verb_bye_unsupported"],
    [{ kind: "sip", sipUri: "sip:desk@pbx.example.com" }, { sipVerb: "dial" }, "transfer_sip_dial_unsupported"],
  ] as const)("refuses %o %o as %s", (overrides, plan, reason) => {
    expect(resolveTransferDestination(stored(overrides as never, plan as never), 0)).toBe(reason);
  });

  it("accepts only public SIP URIs without credentials, parameters or headers", () => {
    expect(normalizeTransferSipUri("sip:desk@PBX.example.com:5061")).toBe("sip:desk@pbx.example.com:5061");
    expect(normalizeTransferSipUri("sips:+14155550100@sip.example.com")).toBe("sips:+14155550100@sip.example.com");
    for (const unsafe of [
      "sip:desk@10.0.0.5", "sip:desk@127.0.0.1", "sip:desk@localhost", "sip:desk@internal",
      "sip:user:secret@pbx.example.com", "sip:desk@pbx.example.com;transport=udp", "sip:desk@pbx.example.com?X-Header=1",
      "http://pbx.example.com", "sip:@pbx.example.com", "sip:desk@169.254.169.254",
    ]) {
      expect(normalizeTransferSipUri(unsafe), unsafe).toBeNull();
    }
  });

  it("gives a destination without an id a stable one", () => {
    const resolved = resolveTransferDestination(stored({ id: undefined }), 2);
    expect(typeof resolved === "object" && resolved.id).toBe("destination-3");
  });
});

describe("REFER instructions", () => {
  it("matches the carrier's report of the target exactly, in any of its forms", () => {
    expect(referTargetMatches("<sip:+14155550100@acalys.sip.twilio.com>", "phone", "+14155550100")).toBe(true);
    expect(referTargetMatches("tel:+14155550100", "phone", "+14155550100")).toBe(true);
    expect(referTargetMatches("<sip:+14155550100@x;user=phone>", "phone", "+14155550100")).toBe(true);
    expect(referTargetMatches("tel:+14155550199", "phone", "+14155550100")).toBe(false);
    expect(referTargetMatches("tel:14155550100", "phone", "+14155550100")).toBe(false);
    expect(referTargetMatches("<sip:desk@PBX.example.com>", "sip", "sip:desk@pbx.example.com")).toBe(true);
    expect(referTargetMatches("sip:desk@evil.example.com", "sip", "sip:desk@pbx.example.com")).toBe(false);
  });

  it("dials exactly the committed destination, escaped", () => {
    expect(twilioTransferDocument({ kind: "phone", target: "+14155550100" }))
      .toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Dial answerOnBridge="true" timeout="30"><Number>+14155550100</Number></Dial></Response>');
    expect(twilioTransferDocument({ kind: "sip", target: "sip:a&b@pbx.example.com" })).toContain("<Sip>sip:a&amp;b@pbx.example.com</Sip>");
  });

  it("offers the REFER route on the media leg of an answered call", () => {
    const document = twilioAnswerDocument(
      { kind: "sip", uri: "sip:room@sip.acalys.test", username: "u", password: "p", headers: {} },
      { referUrl: "https://carrier.acalys.test/carrier/twilio/refer/pn_1?x=1&y=2" },
    );
    expect(document).toContain('referUrl="https://carrier.acalys.test/carrier/twilio/refer/pn_1?x=1&amp;y=2" referMethod="POST"');
  });
});
