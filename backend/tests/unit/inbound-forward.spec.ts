import { describe, expect, it } from "vitest";
import {
  cloudonixForwardDocument, plivoForwardDocument, telnyxForwardTransfer, twilioForwardDocument,
  vobizForwardDocument, vonageForwardNcco,
} from "../../src/modules/calls/inbound/inbound-forward.js";
import { FALLBACK_ELIGIBLE_REFUSALS } from "../../src/modules/calls/inbound/inbound-fallback.service.js";

const forward = { destination: "+14155557777", maxSeconds: 1800 };
const elements = (xml: string) => [...xml.matchAll(/<([A-Za-z]+)[\s/>]/g)].map((match) => match[1]).filter((name) => name !== "Response");

describe("forwarding a refused caller", () => {
  it.each([
    ["twilio", twilioForwardDocument],
    ["plivo", plivoForwardDocument],
    ["vobiz", vobizForwardDocument],
    ["cloudonix", cloudonixForwardDocument],
  ])("%s: one Dial to one Number, bounded ring and length, and no answering verb before it", (_carrier, render) => {
    const xml = render(forward);
    expect(elements(xml)).toEqual(["Dial", "Number"]);
    expect(xml).toContain("<Number>+14155557777</Number>");
    expect(xml).toContain('timeout="30"');
    expect(xml).toContain('timeLimit="1800"');
  });

  it("keeps Twilio's caller unanswered until the fallback picks up", () => {
    expect(twilioForwardDocument(forward)).toContain('answerOnBridge="true"');
  });

  it("dials Vonage from the number that was called, without the plus, within Vonage's limit", () => {
    expect(vonageForwardNcco(forward, "+14155551000")).toEqual([{
      action: "connect", from: "14155551000", timeout: 30, limit: 1800,
      endpoint: [{ type: "phone", number: "14155557777" }],
    }]);
  });

  it("transfers a Telnyx call to the fallback with a ring timeout and a time limit", () => {
    expect(telnyxForwardTransfer(forward)).toEqual({ to: "+14155557777", timeout_secs: 30, time_limit_secs: 1800 });
  });

  it("refuses to render anything but an E.164 destination and a bounded time limit", () => {
    for (const bad of ["14155557777", "+1415<Say>", "sip:x@example.com", "+0123456789"]) {
      expect(() => twilioForwardDocument({ destination: bad, maxSeconds: 1800 })).toThrow();
      expect(() => telnyxForwardTransfer({ destination: bad, maxSeconds: 1800 })).toThrow();
    }
    for (const maxSeconds of [0, 59, 7201, 1.5]) {
      expect(() => plivoForwardDocument({ destination: "+14155557777", maxSeconds })).toThrow();
    }
    expect(() => vonageForwardNcco(forward, "not-a-number")).toThrow();
  });

  it("is offered only for refusals a person could still take", () => {
    expect([...FALLBACK_ELIGIBLE_REFUSALS].sort()).toEqual([
      "concurrency_invariant_missing", "number_not_routed", "organization_concurrency_exhausted",
      "route_target_missing", "route_target_unpublished",
    ]);
    expect(FALLBACK_ELIGIBLE_REFUSALS.has("number_unknown")).toBe(false);
    expect(FALLBACK_ELIGIBLE_REFUSALS.has("number_not_registered")).toBe(false);
  });
});
